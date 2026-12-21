import { describe, expect, it } from 'vitest';
import {
  MAX_PEER_NOTE_LENGTH,
  MAX_PEERS,
  PEER_STORE_VERSION,
  emptyPeerStore,
  findPeer,
  normalizePeerStore,
  peerRows,
  rememberPeer,
  resolveGateTarget,
  setPeerNote,
} from './peers.js';

const store = (peers: unknown[]) => normalizePeerStore({ version: PEER_STORE_VERSION, peers });

describe('normalizePeerStore', () => {
  it('缺字段与垃圾输入都收敛成一份可用的空表', () => {
    for (const raw of [undefined, null, 42, 'nope', {}, { peers: 'nope' }]) {
      expect(normalizePeerStore(raw)).toEqual({ version: PEER_STORE_VERSION, peers: [] });
      expect(emptyPeerStore()).toEqual({ version: PEER_STORE_VERSION, peers: [] });
    }
  });

  it('给裸地址补上默认端口、丢掉路径，显式端口原样保留', () => {
    expect(store([{ url: '10.0.0.2' }, { url: 'http://mac.local:9102/files' }])).toEqual({
      version: PEER_STORE_VERSION,
      peers: [
        { url: 'http://10.0.0.2:8787', note: '' },
        { url: 'http://mac.local:9102', note: '' },
      ],
    });
  });

  it('丢掉非法项，并按 host:port 去重（第一份记录胜出）', () => {
    expect(
      store([
        { url: 'http://10.0.0.2:9102', note: '办公室' },
        { url: '10.0.0.2:9102', note: '重复' },
        { url: '' },
        { url: 'ftp://10.0.0.2' },
        { url: 'http://' },
        { url: '两台 机器' },
        null,
        { note: '没有地址' },
      ]),
    ).toEqual({ version: PEER_STORE_VERSION, peers: [{ url: 'http://10.0.0.2:9102', note: '办公室' }] });
  });

  it('不再在运行时读取旧存储形态，但仍清洗当前对象里的非法条目', () => {
    expect(normalizePeerStore(['http://10.0.0.2:9102', '192.168.1.5'])).toEqual(emptyPeerStore());
    expect(normalizePeerStore({ peers: [{ url: 'http://10.0.0.2:9102' }] })).toEqual(emptyPeerStore());
    expect(
      normalizePeerStore({
        version: PEER_STORE_VERSION,
        peers: [{ url: 'http://10.0.0.2:9102' }, { url: 'ftp://invalid' }, null],
      }),
    ).toEqual({
      version: PEER_STORE_VERSION,
      peers: [{ url: 'http://10.0.0.2:9102', note: '' }],
    });
  });

  it('保留普通网页的完整入口地址，不把它误归一成 Mica 运行时', () => {
    expect(
      store([
        { url: 'https://www.zhihu.com/', kind: 'web' },
        { url: 'https://www.zhihu.com/question/123?source=home#answer', kind: 'web' },
        { url: 'http://10.0.0.2:8787/files' },
      ]).peers,
    ).toEqual([
      { url: 'https://www.zhihu.com/', note: '', kind: 'web' },
      { url: 'https://www.zhihu.com/question/123?source=home#answer', note: '', kind: 'web' },
      { url: 'http://10.0.0.2:8787', note: '' },
    ]);
  });

  it('备注折叠空白、去首尾并限长', () => {
    const [peer] = store([{ url: 'http://10.0.0.2:9102', note: `  办公室\n 的   Mac ${'x'.repeat(80)}` }]).peers;
    expect(peer?.note.startsWith('办公室 的 Mac')).toBe(true);
    expect(peer?.note).toHaveLength(MAX_PEER_NOTE_LENGTH);
  });

  it('超过上限时截断', () => {
    const raw = Array.from({ length: MAX_PEERS + 3 }, (_, index) => ({ url: `http://10.0.0.${index + 1}:9102` }));
    expect(store(raw).peers).toHaveLength(MAX_PEERS);
  });
});

describe('rememberPeer', () => {
  it('插到最前，并保留这台机器的备注', () => {
    const first = rememberPeer(emptyPeerStore(), 'http://10.0.0.2:9102');
    const noted = setPeerNote(first, '10.0.0.2:9102', '办公室的 Mac');
    const again = rememberPeer(noted, 'http://10.0.0.2:9102/');
    expect(again.peers).toEqual([{ url: 'http://10.0.0.2:9102', note: '办公室的 Mac' }]);

    const second = rememberPeer(again, '192.168.1.5');
    expect(second.peers.map((peer) => peer.url)).toEqual(['http://192.168.1.5:8787', 'http://10.0.0.2:9102']);
  });

  it('非法地址原样返回 store', () => {
    const current = rememberPeer(emptyPeerStore(), 'http://10.0.0.2:9102');
    expect(rememberPeer(current, '  ')).toBe(current);
    expect(rememberPeer(current, 'ftp://10.0.0.2')).toBe(current);
  });

  it('超过上限时丢掉最旧的一条', () => {
    let current = emptyPeerStore();
    for (let index = 0; index < MAX_PEERS + 2; index += 1) {
      current = rememberPeer(current, `http://10.0.1.${index + 1}:9102`);
    }
    expect(current.peers).toHaveLength(MAX_PEERS);
    expect(current.peers[0]?.url).toBe(`http://10.0.1.${MAX_PEERS + 2}:9102`);
  });
});

describe('setPeerNote', () => {
  it('改已存在那条的备注，地址按同机匹配', () => {
    const current = rememberPeer(emptyPeerStore(), 'http://10.0.0.2:9102');
    expect(setPeerNote(current, '10.0.0.2:9102', '办公室').peers[0]?.note).toBe('办公室');
    // 裸地址补的是默认端口，不是「清单里某台机器的端口」
    expect(setPeerNote(current, '10.0.0.2', '办公室')).toBe(current);
  });

  it('地址不在清单里时原样返回', () => {
    const current = rememberPeer(emptyPeerStore(), 'http://10.0.0.2:9102');
    expect(setPeerNote(current, '192.168.1.5', '家里')).toBe(current);
    expect(setPeerNote(current, '', '家里')).toBe(current);
  });
});

describe('findPeer', () => {
  it('按同机匹配，没有就返回 null', () => {
    const current = setPeerNote(rememberPeer(emptyPeerStore(), 'http://10.0.0.2:9102'), '10.0.0.2:9102', '办公室');
    expect(findPeer(current, 'http://10.0.0.2:9102')).toEqual({ url: 'http://10.0.0.2:9102', note: '办公室' });
    expect(findPeer(current, '192.168.1.5')).toBeNull();
    expect(findPeer(current, 'nope')).toBeNull();
  });
});

describe('peerRows', () => {
  const peers = [
    { url: 'http://127.0.0.1:8787' },
    { url: 'http://10.0.0.2:9102', note: '办公室的 Mac' },
    { url: 'http://10.0.0.3:9102' },
  ];

  it('排除当前这台', () => {
    expect(peerRows('http://10.0.0.2:9102', store(peers)).map((peer) => peer.url)).toEqual(['http://10.0.0.3:9102']);
  });

  it('当前不在本机时，本机默认地址不重复出现', () => {
    expect(peerRows('http://10.0.0.9:9102', store(peers)).map((peer) => peer.url)).toEqual([
      'http://10.0.0.2:9102',
      'http://10.0.0.3:9102',
    ]);
  });

  it('当前就在本机时，清单里的本机地址就是当前这台，不重复出现', () => {
    expect(peerRows('http://127.0.0.1:8787', store(peers)).map((peer) => peer.url)).toEqual([
      'http://10.0.0.2:9102',
      'http://10.0.0.3:9102',
    ]);
  });

  it('当前在本机但换了端口时，清单里的默认本机地址仍是一行', () => {
    expect(peerRows('http://127.0.0.1:9101', store(peers)).map((peer) => peer.url)).toEqual([
      'http://127.0.0.1:8787',
      'http://10.0.0.2:9102',
      'http://10.0.0.3:9102',
    ]);
  });

  it('保留备注并按原顺序排列', () => {
    const rows = peerRows('http://10.0.0.9:9102', store(peers));
    expect(rows[0]).toEqual({ url: 'http://10.0.0.2:9102', note: '办公室的 Mac' });
  });

});

describe('resolveGateTarget', () => {
  it('把门禁页换成它 next 指向的入口', () => {
    expect(resolveGateTarget('https://mica.example.com/__mica_login?next=/')).toBe('https://mica.example.com/');
    expect(resolveGateTarget('https://mica.example.com/login?p=1&next=%2F%3Fsession%3Done')).toBe(
      'https://mica.example.com/?session=one',
    );
    expect(resolveGateTarget('https://mica.example.com/auth/return?redirect_uri=/files')).toBe(
      'https://mica.example.com/files',
    );
  });

  it('不像门禁页、或没带可用的站内路径时原样返回', () => {
    expect(resolveGateTarget('https://www.zhihu.com/question/123?source=home#answer')).toBe(
      'https://www.zhihu.com/question/123?source=home#answer',
    );
    // 登录页但没有 next：目的地就是它自己
    expect(resolveGateTarget('https://mica.example.com/login')).toBe('https://mica.example.com/login');
    for (const risky of ['//evil.example/x', 'https://evil.example/', '/../etc', '/a\\b']) {
      const url = `https://mica.example.com/login?next=${encodeURIComponent(risky)}`;
      expect(resolveGateTarget(url)).toBe(url);
    }
  });

  it('清单里的门禁页地址在读取时收敛成入口，写回后不再出现', () => {
    const current = store([{ url: 'https://mica.example.com/__mica_login?next=/?session=one', kind: 'web' }]);
    expect(current.peers).toEqual([{ url: 'https://mica.example.com/?session=one', note: '', kind: 'web' }]);
    // 同一个站点再记一次不会留下两条（旧的门禁页那条已经被收敛过）
    expect(rememberPeer(current, 'https://mica.example.com/?session=one', undefined, 'web').peers).toHaveLength(1);
  });
});
