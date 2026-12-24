import type { ReactNode } from 'react';

type PageFrameProps = {
  title: string;
  /** 一页一句话的说明：放在标题下面，回答「这一页管什么」。 */
  description?: string;
  /**
   * 位置行。给字符串时它就是位置本身；给对象时 `title` 用作悬浮提示——
   * 页头只放得下一行，完整说明（例如这份配置存在云端还是本机、第几个 revision）
   * 应该留在悬浮里，而不是挤掉标题。
   */
  path?: string | { value: string; title?: string };
  actions?: ReactNode;
  children: ReactNode;
  immersive?: boolean;
};

export function PageFrame({ title, description, path, actions, children, immersive = false }: PageFrameProps) {
  if (immersive) {
    return (
      <main className="page-frame page-frame-immersive">
        <section className="page-panel page-panel-immersive">{children}</section>
      </main>
    );
  }

  return (
    <section className="page-frame">
      <header className="page-head">
        <div className="page-head-copy">
          {/* 标题与位置行同排：位置是标题的注脚，不是独立一行。 */}
          <div className="page-head-title">
            <h1 tabIndex={-1}>{title}</h1>
            {path ? (
              typeof path === 'string' ? (
                <PagePath value={path} />
              ) : (
                <PagePath value={path.value} title={path.title} />
              )
            ) : null}
          </div>
          {description ? <p className="page-description">{description}</p> : null}
        </div>
        {actions ? <div className="page-head-actions">{actions}</div> : null}
      </header>

      <div className="page-panel">{children}</div>
    </section>
  );
}

/**
 * 页头的位置行：目录压暗、文件名提亮，长路径裁掉前面的层级。
 *
 * 页头写长路径时（例如临时 home 下的 SQLite 或插件设置）一行能占掉整个页宽，
 * 而且真正有用的只有末尾那段。这里按「…/末三级/文件名」收拢，完整路径留在 title 里。
 * 文档定位串和服务地址原样显示，只继承淡色。
 */
function PagePath({ value, title }: { value: string; title?: string }) {
  const hover = title ?? value;
  const separator = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  if (value.includes('://') || separator < 0 || separator === value.length - 1) {
    return (
      <p className="page-path" title={hover}>
        <span className="page-path-text">{value}</span>
      </p>
    );
  }

  const dir = value.slice(0, separator + 1);
  const base = value.slice(separator + 1);
  return (
    <p className="page-path" title={hover}>
      <span className="page-path-dir">{compactDir(dir)}</span>
      <span className="page-path-file">{base}</span>
    </p>
  );
}

/** 只留最后三段：足够定位又不至于把页头撑满。 */
function compactDir(dir: string): string {
  const parts = dir.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 3) return dir;
  return `…/${parts.slice(-3).join('/')}/`;
}
