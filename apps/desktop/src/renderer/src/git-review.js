/** A review belongs to a comparison and to the exact content that was read. */
export function reviewScope(root, base) {
  // 同一个仓库对同一条基线可以有多个目标提交：不把 head 算进作用域，先把 A 分支
  // 标成已评审，再去看 B 分支时 A 的标记会被顶掉。
  return JSON.stringify([root || '', base?.ref || 'auto', base?.head || '', !!base?.direct])
}

/**
 * 这份比较的「原始 / 修改后」各是哪份内容（`git:file` 的 base 参数）。
 * 提交对提交时两边都是提交；否则修改后一侧是工作区、原始一侧是基线提交。
 */
export function reviewCompareBase(repository) {
  return repository?.headHash
    ? {
        // 提交对提交：比较点与目标提交都在仓库对象库里，工作区一个字节都不读。
        mode: 'refs',
        ref: repository.compareRef,
        head: repository.headHash,
        headLabel: repository.headLabel || repository.head,
        label: repository.baseLabel || 'HEAD'
      }
    : {
        mode: 'snapshot',
        ref: repository?.compareRef,
        label: repository?.baseLabel || 'HEAD'
      }
}

export function isFileReviewed(file, reviewed) {
  return !!file?.fingerprint && reviewed?.[file.path] === file.fingerprint
}

export function updateReviewed(reviewed, files, checked) {
  const next = { ...reviewed }
  for (const file of files) {
    if (checked && file.fingerprint) next[file.path] = file.fingerprint
    else delete next[file.path]
  }
  return next
}

/** Keep opened comparisons in sync without reloading Monaco on every poll. */
export function reconcileReviewTabs(tabs, files, base) {
  const byPath = new Map(files.map((file) => [file.path, file]))
  let changed = false
  const next = []
  for (const tab of tabs) {
    const file = byPath.get(tab.path)
    if (!file) {
      changed = true
      continue
    }
    if (
      file.fingerprint === tab.fingerprint &&
      file.status === tab.status &&
      file.binary === tab.binary &&
      JSON.stringify(tab.base) === JSON.stringify(base)
    )
      next.push(tab)
    else {
      changed = true
      next.push({ ...file, base, preview: tab.preview })
    }
  }
  return changed ? next : tabs
}

/** Single-click reuses a preview; double-click and batch open keep tabs. */
export function openReviewTabs(state, selected, base, pin = false) {
  const files = Array.isArray(selected) ? selected : [selected]
  const fixed = pin || Array.isArray(selected)
  let tabs = [...state.tabs]
  for (const file of files) {
    if (!file?.path) continue
    const existing = tabs.findIndex((tab) => tab.path === file.path)
    if (existing >= 0) {
      if (fixed && tabs[existing].preview) tabs[existing] = { ...tabs[existing], preview: false }
      continue
    }
    if (!fixed) tabs = tabs.filter((tab) => !tab.preview)
    tabs.push({ ...file, base, preview: !fixed })
  }
  return { ...state, tabs, active: files[0]?.path || state.active }
}

export function closeReviewTab(state, path) {
  const index = state.tabs.findIndex((tab) => tab.path === path)
  const tabs = state.tabs.filter((tab) => tab.path !== path)
  return {
    tabs,
    active:
      state.active === path ? tabs[Math.min(index, tabs.length - 1)]?.path || null : state.active
  }
}
