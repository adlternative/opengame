// Desktop-only APIs belong to the shell. The mounted browser has no local file bridge.
export function isDesktopApp(): false {
  return false;
}

export function getDesktopBridge(): undefined {
  return undefined;
}
