/**
 * A real 965-byte ONNX model with the lens input/output contract, for testing without a trained lens.
 * Every tensor comes from a stride-4 1x1 convolution: a pure red cell is a "button", a pure blue
 * cell is a "link", every box is 40x20 px centered on its cell, and every element is "disabled".
 * Screen states are the sigmoid of the mean normalized R, G and B.
 */
export const TINY_LENS_ONNX_BASE64 =
  'CAg6ugcKSAoFaW1hZ2UKBGhtX3cKBGhtX2ISBGhtX2wiBENvbnYqFQoMa2VybmVsX3NoYXBlQAFAAaABByoQCgdzdH' +
  'JpZGVzQARABKABBwoTCgRobV9sEgJobSIHU2lnbW9pZApGCgVpbWFnZQoEd2hfdwoEd2hfYhICd2giBENvbnYqFQoM' +
  'a2VybmVsX3NoYXBlQAFAAaABByoQCgdzdHJpZGVzQARABKABBwpJCgVpbWFnZQoFcmVnX3cKBXJlZ19iEgNyZWciBE' +
  'NvbnYqFQoMa2VybmVsX3NoYXBlQAFAAaABByoQCgdzdHJpZGVzQARABKABBwpgCgVpbWFnZQoMZWxlbV9zdGF0ZV93' +
  'CgxlbGVtX3N0YXRlX2ISDGVsZW1fc3RhdGVfbCIEQ29udioVCgxrZXJuZWxfc2hhcGVAAUABoAEHKhAKB3N0cmlkZX' +
  'NABEAEoAEHCiMKDGVsZW1fc3RhdGVfbBIKZWxlbV9zdGF0ZSIHU2lnbW9pZAo2CgVpbWFnZRIBbSIKUmVkdWNlTWVh' +
  'bioNCgRheGVzQAJAA6ABByoPCghrZWVwZGltcxgAoAECChoKAW0SDHNjcmVlbl9zdGF0ZSIHU2lnbW9pZBIEdGlueS' +
  'oqCAIIAwgBCAEQASIYAABAQAAAQMAAAAAAAAAAAAAAQMAAAEBAQgRobV93KhQIAhABIggAAMDAAADAwEIEaG1fYioq' +
  'CAIIAwgBCAEQASIYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQgR3aF93KhQIAhABIggAACBBAACgQEIEd2hfYiorCA' +
  'IIAwgBCAEQASIYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQgVyZWdfdyoVCAIQASIIAAAAPwAAAD9CBXJlZ19iKiYI' +
  'AQgDCAEIARABIgwAAAAAAAAAAAAAAABCDGVsZW1fc3RhdGVfdyoYCAEQASIEAABAQEIMZWxlbV9zdGF0ZV9iWioKBW' +
  'ltYWdlEiEKHwgBEhsKAggBCgIIAwoIEgZoZWlnaHQKBxIFd2lkdGhiIAoCaG0SGgoYCAESFAoCCAEKAggCCgQSAmZo' +
  'CgQSAmZ3YiAKAndoEhoKGAgBEhQKAggBCgIIAgoEEgJmaAoEEgJmd2IhCgNyZWcSGgoYCAESFAoCCAEKAggCCgQSAm' +
  'ZoCgQSAmZ3YigKCmVsZW1fc3RhdGUSGgoYCAESFAoCCAEKAggBCgQSAmZoCgQSAmZ3Yh4KDHNjcmVlbl9zdGF0ZRIO' +
  'CgwIARIICgIIAQoCCANCBAoAEBE=';

export const TINY_LENS_MANIFEST = {
  schemaVersion: 1,
  name: 'tiny',
  version: '0.0.1',
  roles: ['button', 'link'],
  elemStates: ['disabled'],
  screenStates: ['reddish', 'greenish', 'bluish'],
};
