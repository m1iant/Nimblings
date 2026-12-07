import {
	CONVERSATION_INPUT_LIMITS,
	ConversationInputError,
	type InputImageMime,
} from "./conversationInput";

/** Parse container dimensions before a decoder/provider can allocate image pixels. */
export function inspectInputImage(bytes: Uint8Array): {
	mime: InputImageMime;
	width: number;
	height: number;
} {
	if (!bytes.length || bytes.length > CONVERSATION_INPUT_LIMITS.maxImageBytes)
		invalid("Image byte limit exceeded.");
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let image: { mime: InputImageMime; width: number; height: number };
	if (
		data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
	)
		image = png(data);
	else if (data[0] === 0xff && data[1] === 0xd8) image = jpeg(data);
	else if (
		data.toString("ascii", 0, 4) === "RIFF" &&
		data.toString("ascii", 8, 12) === "WEBP"
	)
		image = webp(data);
	else invalid("Select a PNG, JPEG, or WebP image.");
	if (
		!image.width ||
		!image.height ||
		image.width > CONVERSATION_INPUT_LIMITS.maxImageSide ||
		image.height > CONVERSATION_INPUT_LIMITS.maxImageSide ||
		image.width * image.height > CONVERSATION_INPUT_LIMITS.maxImagePixels
	)
		invalid(
			"Image dimensions exceed 8192 pixels per side or 32 million pixels.",
		);
	return image;
}

function png(data: Buffer): {
	mime: "image/png";
	width: number;
	height: number;
} {
	let offset = 8;
	let dimensions: { width: number; height: number } | undefined;
	let imageData = false;
	let ended = false;
	while (offset + 12 <= data.length) {
		const length = data.readUInt32BE(offset);
		const end = offset + 12 + length;
		if (end > data.length) invalid("Truncated PNG image.");
		const kind = data.toString("ascii", offset + 4, offset + 8);
		if (
			crc32(data.subarray(offset + 4, end - 4)) !== data.readUInt32BE(end - 4)
		)
			invalid("Invalid PNG checksum.");
		if (offset === 8 && kind !== "IHDR") invalid("PNG header is missing.");
		if (kind === "IHDR") {
			if (dimensions || length !== 13) invalid("Invalid PNG header.");
			dimensions = {
				width: data.readUInt32BE(offset + 8),
				height: data.readUInt32BE(offset + 12),
			};
			const depths: Record<number, number[]> = {
				0: [1, 2, 4, 8, 16],
				2: [8, 16],
				3: [1, 2, 4, 8],
				4: [8, 16],
				6: [8, 16],
			};
			if (
				!depths[data[offset + 17] ?? -1]?.includes(data[offset + 16] ?? -1) ||
				data[offset + 18] !== 0 ||
				data[offset + 19] !== 0 ||
				(data[offset + 20] ?? 2) > 1
			)
				invalid("Invalid PNG encoding.");
		}
		if (kind === "IDAT" && length > 0) imageData = true;
		if (kind === "acTL") invalid("Animated input images are unsupported.");
		offset = end;
		if (kind === "IEND") {
			if (length !== 0) invalid("Invalid PNG end.");
			ended = true;
			break;
		}
	}
	if (!dimensions || !imageData || !ended || offset !== data.length)
		invalid("Incomplete PNG image.");
	return { mime: "image/png", ...dimensions };
}

function jpeg(data: Buffer): {
	mime: "image/jpeg";
	width: number;
	height: number;
} {
	if (
		data.length < 4 ||
		data[data.length - 2] !== 0xff ||
		data[data.length - 1] !== 0xd9
	)
		invalid("Incomplete JPEG image.");
	let offset = 2;
	let dimensions: { width: number; height: number } | undefined;
	while (offset < data.length - 2) {
		if (data[offset++] !== 0xff) invalid("Invalid JPEG marker.");
		while (data[offset] === 0xff) offset++;
		const marker = data[offset++];
		if (marker === 0xda) {
			if (!dimensions || offset + 2 > data.length)
				invalid("JPEG frame is missing.");
			const length = data.readUInt16BE(offset);
			if (length < 6 || offset + length >= data.length - 2)
				invalid("Incomplete JPEG scan.");
			return { mime: "image/jpeg", ...dimensions };
		}
		if (offset + 2 > data.length) invalid("Truncated JPEG marker.");
		const length = data.readUInt16BE(offset);
		if (length < 2 || offset + length > data.length)
			invalid("Invalid JPEG segment length.");
		if (
			marker !== undefined &&
			marker >= 0xc0 &&
			marker <= 0xcf &&
			![0xc4, 0xc8, 0xcc].includes(marker)
		) {
			if (length < 8 || dimensions) invalid("Invalid JPEG frame.");
			dimensions = {
				height: data.readUInt16BE(offset + 3),
				width: data.readUInt16BE(offset + 5),
			};
			if (length !== 8 + 3 * (data[offset + 7] ?? 0))
				invalid("Invalid JPEG components.");
		}
		offset += length;
	}
	invalid("JPEG scan is missing.");
}

function webp(data: Buffer): {
	mime: "image/webp";
	width: number;
	height: number;
} {
	if (data.length < 20 || data.readUInt32LE(4) + 8 !== data.length)
		invalid("Invalid WebP container.");
	let offset = 12;
	let canvas: { width: number; height: number } | undefined;
	let dimensions: { width: number; height: number } | undefined;
	while (offset + 8 <= data.length) {
		const kind = data.toString("ascii", offset, offset + 4);
		const length = data.readUInt32LE(offset + 4);
		const start = offset + 8;
		const end = start + length;
		if (end > data.length) invalid("Truncated WebP chunk.");
		if (kind === "VP8X") {
			if (length !== 10 || canvas || (data[start] ?? 0) & 2)
				invalid("Invalid or animated WebP canvas.");
			canvas = {
				width: data.readUIntLE(start + 4, 3) + 1,
				height: data.readUIntLE(start + 7, 3) + 1,
			};
		} else if (kind === "VP8 ") {
			if (
				dimensions ||
				length < 10 ||
				!data
					.subarray(start + 3, start + 6)
					.equals(Buffer.from([0x9d, 0x01, 0x2a]))
			)
				invalid("Invalid WebP frame.");
			dimensions = {
				width: data.readUInt16LE(start + 6) & 0x3fff,
				height: data.readUInt16LE(start + 8) & 0x3fff,
			};
		} else if (kind === "VP8L") {
			if (
				dimensions ||
				length < 5 ||
				data[start] !== 0x2f ||
				(data[start + 4] ?? 0) >> 5 !== 0
			)
				invalid("Invalid WebP lossless frame.");
			const bits = data.readUInt32LE(start + 1);
			dimensions = {
				width: (bits & 0x3fff) + 1,
				height: ((bits >>> 14) & 0x3fff) + 1,
			};
		} else if (kind === "ANIM" || kind === "ANMF")
			invalid("Animated input images are unsupported.");
		offset = end + (length % 2);
	}
	if (
		!dimensions ||
		offset !== data.length ||
		(canvas &&
			(canvas.width !== dimensions.width ||
				canvas.height !== dimensions.height))
	)
		invalid("Incomplete WebP image.");
	return { mime: "image/webp", ...dimensions };
}

function crc32(bytes: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++)
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function invalid(message: string): never {
	throw new ConversationInputError("INPUT_IMAGE_INVALID", message);
}
