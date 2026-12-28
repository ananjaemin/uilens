/**
 * Copies an ONNX model, replacing the height and width of its input with fixed numbers.
 *
 * CoreML is only fast on static shapes and lens models have dynamic ones. ONNX Runtime can pin them
 * with `freeDimensionOverrides`, but `onnxruntime-node` 1.31.1 ignores that option although its
 * types list it. Once the input shape is a number, ONNX Runtime infers every other shape itself.
 */
export function fixInputSize(model: Uint8Array, height: number, width: number): Uint8Array {
  const sizes = new Map([
    [2, height],
    [3, width],
  ]);
  return editField(Buffer.from(model.buffer, model.byteOffset, model.byteLength), INPUT_DIMS, (dim, axis) => {
    const size = sizes.get(axis);
    // `dim_value` is varint field 1. It replaces the `dim_param` name.
    return size === undefined ? dim : Buffer.concat([varint(1 << 3), varint(size)]);
  });
}

/** Protobuf field numbers: ModelProto.graph.input.type.tensor_type.shape.dim. */
const INPUT_DIMS = [7, 11, 2, 1, 2, 1];

/** Rewrites every length-delimited field at `path`, passing its index within its parent. */
function editField(
  message: Buffer,
  [field, ...rest]: number[],
  edit: (value: Buffer, index: number) => Buffer,
): Buffer {
  const parts: Buffer[] = [];
  let index = 0;
  let copied = 0;
  let offset = 0;

  const readVarint = (): number => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      if (offset >= message.length) throw new Error('Truncated ONNX model');
      const byte = message[offset++];
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
  };

  while (offset < message.length) {
    const start = offset;
    const tag = readVarint();
    const wireType = tag % 8;
    if (wireType === 0) readVarint();
    else if (wireType === 1) offset += 8;
    else if (wireType === 5) offset += 4;
    else if (wireType !== 2) throw new Error(`Unexpected protobuf wire type ${wireType} in ONNX model`);
    else {
      const length = readVarint();
      const value = message.subarray(offset, offset + length);
      offset += length;
      if (Math.floor(tag / 8) !== field) continue;
      const edited = rest.length > 0 ? editField(value, rest, edit) : edit(value, index++);
      parts.push(message.subarray(copied, start), varint(tag), varint(edited.length), edited);
      copied = offset;
    }
  }
  if (offset > message.length) throw new Error('Truncated ONNX model');
  return Buffer.concat([...parts, message.subarray(copied)]);
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return Buffer.from([...bytes, value]);
}
