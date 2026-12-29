// Terminating detached process groups by negative PID requires POSIX.
export function isWindowsPlatform(): boolean {
  return process.platform === "win32";
}
