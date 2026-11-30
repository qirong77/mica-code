import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyDocumentKey,
  documentExists,
  readDocument,
  removeDocument,
  resolveDocumentPath,
  scanDocuments,
  writeDocument,
} from './documents.js';

const homes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mica-sync-home-'));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function put(home: string, key: string, content: string): void {
  const path = join(home, key);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

describe('可同步路径白名单', () => {
  it('配置、会话、图片三类在白名单里', () => {
    expect(classifyDocumentKey('config.json')).toBe('config');
    expect(classifyDocumentKey('plugins-state.json')).toBe('config');
    expect(classifyDocumentKey('plugin-settings/web-search.json')).toBe('config');
    expect(classifyDocumentKey('sessions/01HXYZ.json')).toBe('session');
    expect(classifyDocumentKey('images/image-abc.png')).toBe('asset');
  });

  it('机器身份、本机门禁、同步自己的配置都必须排除', () => {
    for (const key of [
      'machine.json',
      'remote-access.json',
      'sync.json',
      'session-index.json',
      'sessions/session-index.json',
      'sessions/index.json',
      'plugin-settings/cloud-sync.json',
      'plugin-settings/remote-workspace.json',
      'plugin-settings/CLOUD-SYNC.json',
      'plugin-settings/remote-workspace.json.bak',
      'plugin-data/cloud-sync/state.json',
      'plugin-data/cloud-sync/data.json',
      'plugin-data/remote-workspace/data.json',
      'plugin-data/ssh/secrets.json',
      'plugin-health/commit.json',
      'file-history/a.json',
      'cache/x',
      'sessions.zip',
      'usage-ledger.jsonl',
    ]) {
      expect(classifyDocumentKey(key)).toBeNull();
    }
  });

  it('拒绝穿越与绝对路径', () => {
    for (const key of ['../etc/passwd', 'sessions/../../x.json', '/etc/passwd', 'sessions//a.json', 'a/b/c.json', 'sessions\\a.json', '']) {
      expect(classifyDocumentKey(key)).toBeNull();
    }
  });

  it('解析出的绝对路径必须落在 MICA_HOME 内', () => {
    const home = makeHome();
    expect(resolveDocumentPath(home, 'sessions/a.json')).toBe(join(home, 'sessions/a.json'));
    expect(() => resolveDocumentPath(home, '../x.json')).toThrow();
  });
});

describe('扫描本地可同步文件', () => {
  it('只收白名单里的文件，并跳过派生索引', () => {
    const home = makeHome();
    put(home, 'config.json', '{"a":1}');
    put(home, 'machine.json', '{"id":"x"}');
    put(home, 'sessions/a.json', '{"id":"a"}');
    put(home, 'sessions/session-index.json', '{}');
    put(home, 'images/p.png', 'png');
    put(home, 'plugin-settings/web-search.json', '{}');
    put(home, 'plugin-settings/cloud-sync.json', '{}');
    put(home, 'plugin-settings/remote-workspace.json', '{"accessKey":"retired-password"}');
    put(home, 'plugin-data/ssh/secrets.json', '{"key":"x"}');

    const { documents } = scanDocuments({ home });
    expect(documents.map((document) => document.key).sort()).toEqual([
      'config.json',
      'images/p.png',
      'plugin-settings/web-search.json',
      'sessions/a.json',
    ]);
  });

  it('正在跑的会话不上传', () => {
    const home = makeHome();
    put(home, 'sessions/running.json', '{"id":"r","turnState":"running","snapshot":{}}');
    put(home, 'sessions/done.json', '{"id":"d","turnState":"completed","snapshot":{}}');
    const { documents, skipped } = scanDocuments({ home });
    expect(documents.map((document) => document.key)).toEqual(['sessions/done.json']);
    expect(skipped).toEqual([{ key: 'sessions/running.json', reason: 'running' }]);
  });

  it('超过上限的文件跳过而不是截断', () => {
    const home = makeHome();
    put(home, 'sessions/big.json', 'x'.repeat(64));
    put(home, 'sessions/small.json', 'x');
    const { documents, skipped } = scanDocuments({ home, maxDocumentBytes: 8 });
    expect(documents.map((document) => document.key)).toEqual(['sessions/small.json']);
    expect(skipped).toEqual([{ key: 'sessions/big.json', reason: 'too_large' }]);
  });

  it('文件没变就复用缓存哈希，不再读正文', () => {
    const home = makeHome();
    put(home, 'sessions/a.json', '{"id":"a"}');
    const path = join(home, 'sessions/a.json');
    const stat = statSync(path);
    // 缓存里放一个明显不对的哈希：如果扫描仍然读正文，就会算出真实哈希而不是这个哨兵值。
    const scanned = scanDocuments({
      home,
      cache: { 'sessions/a.json': { hash: 'cached-not-real', size: stat.size, mtimeMs: stat.mtimeMs } },
    });
    expect(scanned.documents[0]?.hash).toBe('cached-not-real');
    expect(scanned.documents[0]?.size).toBe(stat.size);
  });

  it('mtime 变化后会重新算哈希', () => {
    const home = makeHome();
    put(home, 'sessions/a.json', '{"id":"a"}');
    const first = scanDocuments({ home });
    put(home, 'sessions/a.json', '{"id":"changed"}');
    const second = scanDocuments({ home, cache: { 'sessions/a.json': { ...first.documents[0]!, hash: first.documents[0]!.hash } } });
    expect(second.documents[0]?.hash).not.toBe(first.documents[0]?.hash);
  });
});

describe('读写落盘', () => {
  it('合并插件和已移除插件的本机启停意图均不上传，也不接受其他机器覆盖', () => {
    const home = makeHome();
    const key = 'plugins-state.json';
    put(home, key, JSON.stringify({ disabled: ['cloud-sync', 'todo'] }));
    expect(JSON.parse(readDocument(home, key).toString()).disabled).toEqual(['todo']);
    expect(scanDocuments({ home }).documents.find((doc) => doc.key === key)?.size).toBe(readDocument(home, key).length);
    writeDocument(home, key, Buffer.from('{"disabled":["remote-workspace","ask"]}'));
    expect(JSON.parse(readFileSync(join(home, key), 'utf8')).disabled).toEqual(['ask', 'cloud-sync']);
    removeDocument(home, key);
    expect(JSON.parse(readFileSync(join(home, key), 'utf8')).disabled).toEqual(['cloud-sync']);
  });
  it('写入是原子的，且不留下临时文件', () => {
    const home = makeHome();
    writeDocument(home, 'sessions/a.json', Buffer.from('{"id":"a"}'));
    expect(readDocument(home, 'sessions/a.json').toString()).toBe('{"id":"a"}');
    expect(documentExists(home, 'sessions/a.json')).toBe(true);
    expect(readdirSync(join(home, 'sessions'))).toEqual(['a.json']);
  });

  it('拒绝写到白名单之外', () => {
    const home = makeHome();
    expect(() => writeDocument(home, 'machine.json', Buffer.from('{}'))).toThrow();
    expect(() => writeDocument(home, '../escape.json', Buffer.from('{}'))).toThrow();
  });
});
