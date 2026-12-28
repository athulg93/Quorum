export type ClientPlatform = 'windows' | 'macos' | 'linux';

interface NavigatorWithUserAgentData extends Navigator {
  userAgentData?: { platform?: string };
}

export function detectClientPlatform(): ClientPlatform {
  const nav = navigator as NavigatorWithUserAgentData;
  const platform = (nav.userAgentData?.platform || nav.platform || '').toLowerCase();
  if (platform.includes('win')) return 'windows';
  if (platform.includes('mac')) return 'macos';
  return 'linux';
}

export function clientPlatformLabel(platform = detectClientPlatform()): string {
  if (platform === 'windows') return 'Windows';
  if (platform === 'macos') return 'macOS';
  return 'Linux';
}
