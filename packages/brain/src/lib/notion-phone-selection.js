const DEVICE_DATABASE_ID = '3d4c40c2-ba63-816d-b72d-d520f2cd090a';
const PAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SERIAL = /^[A-Za-z0-9_.-]{1,128}$/;

export async function readNotionPhoneSelection(zh, readPage) {
  if (!zh?.deviceIds?.length && !zh?.hasMoreDevices) return null;
  if (zh.hasMoreDevices || zh.deviceIds.length !== 1 || !PAGE_ID.test(zh.deviceIds[0])) {
    return { error: '请在「设备」中只选择一台手机。' };
  }
  const devicePageId = zh.deviceIds[0];
  let page;
  try {
    page = await readPage(devicePageId);
  } catch (error) {
    if (error.status !== 403 && error.status !== 404) throw error;
  }
  if (page?.id !== devicePageId || page.parent?.database_id !== DEVICE_DATABASE_ID || page.archived || page.in_trash) {
    return { error: '无法读取所选设备的设备清单页，请核对设备选择。' };
  }
  const serial = (page.properties?.['序列号']?.rich_text ?? [])
    .map(part => part.plain_text ?? part.text?.content ?? '').join('').trim();
  if (!SERIAL.test(serial)) return { error: '所选设备在设备清单中缺少有效序列号。' };
  return { device_page_id: devicePageId, serial, account: zh.platformAccount };
}
