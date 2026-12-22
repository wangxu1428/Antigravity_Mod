import { readFileSync } from 'node:fs';

export function projectInfo() {
  let config = {};
  try { config = JSON.parse(readFileSync(new URL('../project.json', import.meta.url), 'utf8')) || {}; } catch {}
  return {
    name: typeof config.name === 'string' && config.name.trim() ? config.name.trim().slice(0, 80) : '中文工作台',
    githubUrl: '',
    subscriptionUrl: typeof config.subscriptionUrl === 'string' ? config.subscriptionUrl : ''
  };
}

export function normalizeUpdateChannel(channel) {
  return channel === 'beta' ? 'beta' : 'stable';
}

export async function checkForUpdates({ currentVersion = '' } = {}) {
  return { status: 'unconfigured', currentVersion, channel: 'stable', prerelease: false };
}

export function createUpdateCheckStore() {
  return {
    setChannel(channel) { return { channel: normalizeUpdateChannel(channel) }; },
    recordResult() {},
    snapshot(currentVersion = '', channel = 'stable') { return { status: 'unconfigured', currentVersion, channel: normalizeUpdateChannel(channel) }; },
    async autoCheck({ currentVersion = '', channel = 'stable' } = {}) { return { status: 'unconfigured', currentVersion, channel: normalizeUpdateChannel(channel) }; },
    async localizeNotes() { return null; },
    dismiss() { return { dismissed: true }; }
  };
}
