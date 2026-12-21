// The desktop runtime pins the Session Service target for its whole lifetime.
// Keep the restart request as a tiny process-local hook so configuration code
// can ask the server to restart without importing the server entrypoint (and
// without creating a circular dependency).
let restartHandler = null

export function setRuntimeRestartHandler(handler) {
  restartHandler = typeof handler === 'function' ? handler : null
  return () => {
    if (restartHandler === handler) restartHandler = null
  }
}

export function requestRuntimeRestart(reason) {
  return restartHandler?.(reason) === true
}
