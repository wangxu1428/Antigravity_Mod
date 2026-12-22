export const LANGUAGE_LABELS = Object.freeze({
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English'
});

export const SUPPORTED_LANGUAGES = Object.freeze(Object.keys(LANGUAGE_LABELS));

export function matchLocale(raw) {
  const value = String(raw || '').trim().toLowerCase().replaceAll('_', '-');
  if (!value) return 'zh-CN';
  if (value === 'zh-tw' || value === 'zh-hk' || value === 'zh-mo' || value.includes('hant')) return 'zh-TW';
  if (value.startsWith('zh')) return 'zh-CN';
  if (value.startsWith('en')) return 'en';
  return 'zh-CN';
}

export function getLocalePack() {
  return null;
}

export { getWebdavMessages } from './webdav.mjs';
