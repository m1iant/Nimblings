const table = Array.from({ length: 256 }, (_, value) => {
	for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
	return value;
});

export function crc32(bytes: Uint8Array, previous = 0) {
	let crc = ~previous;
	for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
	return ~crc >>> 0;
}
