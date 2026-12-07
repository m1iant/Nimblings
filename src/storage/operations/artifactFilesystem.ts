import {
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	type Stats,
} from "node:fs";

export type ArtifactFileSystem = {
	lstat(path: string): Stats;
	open(path: string, flags: number): number;
	fstat(fileDescriptor: number): Stats;
	read(
		fileDescriptor: number,
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	): number;
	close(fileDescriptor: number): void;
};

export const nodeArtifactFileSystem: ArtifactFileSystem = {
	lstat: lstatSync,
	open: openSync,
	fstat: fstatSync,
	read: readSync,
	close: closeSync,
};
