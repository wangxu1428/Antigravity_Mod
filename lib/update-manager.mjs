export async function updateStatus() {
  return { status: 'idle' };
}

export async function startUpdate() {
  throw new Error('本地独立版本已禁用在线更新');
}
