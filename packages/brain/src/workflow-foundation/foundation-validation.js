const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
export function foundationError(code, status = 409) {
  return Object.assign(new Error(code), { code, status, statusCode: status })
}
export function requireFoundation(ok, code, status = 409) {
  if (!ok) throw foundationError(code, status)
}
export function onlyKeys(value, keys) {
  requireFoundation(
    object(value) && Object.keys(value).every((k) => keys.includes(k)),
    'foundation_input_invalid',
    400,
  )
}
