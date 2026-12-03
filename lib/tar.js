// Cronicle Release Archive Extraction
// Unpacks .tar.gz release archives into a new directory, using only built-in
// Node modules.  Only regular files and directories are created: links, devices
// and other special entries are rejected, every name must stay inside the target
// directory, and the unpacked size and entry count are limited.

var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var stream = require('stream/promises');

var BLOCK = 512;

// pax and GNU long name headers are buffered in memory, so keep them small
var MAX_HEADER_DATA = 64 * 1024;

// archive names are shown in errors, so cut them short there
var MAX_NAME_IN_ERROR = 200;

// file system errors that only depend on the names in the archive (a file where a
// directory is needed, a name that is too long), so they repeat on every try
var RE_CONFLICT_CODE = /^(EEXIST|ENOTDIR|EISDIR|ENAMETOOLONG)$/;

function Reader(source, max_bytes) {
	// Pulls exact byte counts out of an async iterable of Buffers.  Every byte
	// that comes in counts towards max_bytes, whatever it is used for (headers,
	// file data, skipped data, padding, trailing data), so no kind of entry can
	// make the decompression run longer than that.
	this.iterator = source[Symbol.asyncIterator]();
	this.buffer = Buffer.alloc(0);
	this.done = false;
	this.max_bytes = max_bytes;
	this.total = 0;
}

Reader.prototype.fill = async function(len) {
	while ((this.buffer.length < len) && !this.done) {
		var result = await this.iterator.next();
		if (result.done) { this.done = true; break; }
		this.total += result.value.length;
		if (this.total > this.max_bytes) throw new Error("Archive unpacks to more than " + this.max_bytes + " bytes");
		this.buffer = this.buffer.length ? Buffer.concat([ this.buffer, result.value ]) : result.value;
	}
};

Reader.prototype.read = async function(len) {
	await this.fill(len);
	if (this.buffer.length < len) throw new Error("Archive is truncated");
	var chunk = this.buffer.subarray(0, len);
	this.buffer = this.buffer.subarray(len);
	return chunk;
};

Reader.prototype.readSome = async function(max) {
	// return between 1 and max bytes, so file data is streamed, not buffered
	await this.fill(1);
	if (!this.buffer.length) throw new Error("Archive is truncated");
	var len = Math.min(max, this.buffer.length);
	var chunk = this.buffer.subarray(0, len);
	this.buffer = this.buffer.subarray(len);
	return chunk;
};

Reader.prototype.skip = async function(len) {
	while (len > 0) len -= (await this.readSome(len)).length;
};

Reader.prototype.atEnd = async function() {
	await this.fill(1);
	return !this.buffer.length;
};

Reader.prototype.drain = async function() {
	// read the rest, so the gzip trailer is still checked (and the rest is counted)
	while (!(await this.atEnd())) this.buffer = Buffer.alloc(0);
};

function readString(header, offset, len) {
	var field = header.subarray(offset, offset + len);
	var end = field.indexOf(0);
	return field.subarray(0, (end > -1) ? end : len).toString('utf8');
}

function readNumber(header, offset, len) {
	// octal text, or GNU base-256 for values that do not fit
	if (header[offset] & 0x80) {
		var value = header[offset] & 0x7f;
		for (var idx = 1; idx < len; idx++) value = (value * 256) + header[offset + idx];
		return value;
	}
	var text = readString(header, offset, len).trim();
	if (!text) return 0;
	if (!text.match(/^[0-7]+$/)) throw new Error("Invalid number in archive header");
	return parseInt(text, 8);
}

function isZeroBlock(header) {
	for (var idx = 0; idx < BLOCK; idx++) {
		if (header[idx]) return false;
	}
	return true;
}

function verifyChecksum(header) {
	// the checksum field itself is summed as if it were eight spaces
	var sum = 8 * 32;
	for (var idx = 0; idx < BLOCK; idx++) {
		if ((idx < 148) || (idx >= 156)) sum += header[idx];
	}
	if (readNumber(header, 148, 8) !== sum) throw new Error("Invalid archive header checksum");
}

function parsePax(data) {
	// records are "<length> <key>=<value>\n", where length counts the whole record
	var fields = {};
	var offset = 0;
	while (offset < data.length) {
		var space = data.indexOf(0x20, offset);
		if (space == -1) break;
		var len = parseInt( data.subarray(offset, space).toString('ascii'), 10 );
		if (!(len > 0) || (offset + len > data.length)) throw new Error("Invalid pax header in archive");
		var record = data.subarray(space + 1, offset + len - 1).toString('utf8');
		var eq = record.indexOf('=');
		if (eq > 0) fields[ record.substring(0, eq) ] = record.substring(eq + 1);
		offset += len;
	}
	return fields;
}

function showName(name) {
	// pax and GNU long names can be up to MAX_HEADER_DATA long
	return (name.length > MAX_NAME_IN_ERROR) ? (name.substring(0, MAX_NAME_IN_ERROR) + '...') : name;
}

function getSafeName(name) {
	// Relative path below the target directory, or an error.  "." segments are
	// dropped, and absolute names or ".." segments are refused outright.
	if (name.indexOf('\0') > -1) throw new Error("Archive entry name contains a NUL byte");
	if (name.match(/^\//)) throw new Error("Archive entry has an absolute path: " + showName(name));
	var parts = name.split('/').filter( function(part) { return part && (part != '.'); } );
	if (parts.indexOf('..') > -1) throw new Error("Archive entry leaves the target directory: " + showName(name));
	return parts.join('/');
}

function getTargetPath(dest, name) {
	// second line of defense, in case the name check above is ever loosened
	var target = path.resolve(dest, name);
	if (target.indexOf(dest + path.sep) !== 0) throw new Error("Archive entry leaves the target directory: " + showName(name));
	return target;
}

async function makeDirs(dir) {
	// mkdir() applies the process umask, so set the mode of every new directory
	// explicitly, like the file modes, for jobs that run under another user
	var first = await fs.promises.mkdir(dir, { recursive: true, mode: 0o755 });
	if (!first) return;
	for (var part = dir; part.length >= first.length; part = path.dirname(part)) {
		await fs.promises.chmod(part, 0o755);
	}
}

async function writeFile(reader, target, name, size, mode) {
	// 'wx' never follows or replaces an existing path, so duplicates are refused
	var handle;
	try { handle = await fs.promises.open(target, 'wx', mode); }
	catch (err) {
		if (err.code == 'EEXIST') throw new Error("Archive contains a duplicate entry: " + showName(name));
		throw err;
	}
	try {
		var left = size;
		while (left > 0) {
			var chunk = await reader.readSome(left);
			await handle.write(chunk);
			left -= chunk.length;
		}
		// apply the mode exactly, independent of the process umask
		await handle.chmod(mode);
	}
	finally {
		await handle.close();
	}
}

async function extractEntries(reader, dest, max_entries) {
	var entries = 0;
	var long_name = null;
	var pax = {};

	while (!(await reader.atEnd())) {
		var header = await reader.read(BLOCK);
		if (isZeroBlock(header)) break; // end of archive marker

		// every header counts, pax and GNU long name headers included
		if (++entries > max_entries) throw new Error("Archive has more than " + max_entries + " entries");

		verifyChecksum(header);
		var type = String.fromCharCode(header[156] || 0x30);
		var size = readNumber(header, 124, 12);
		var padding = (BLOCK - (size % BLOCK)) % BLOCK;

		if ((type == 'x') || (type == 'L') || (type == 'g')) {
			// pax extended header or GNU long name, both apply to the next entry,
			// or a pax global header, which holds nothing that matters here
			if (size > MAX_HEADER_DATA) throw new Error("Archive header data is too large");
			var data = await reader.read(size);
			await reader.skip(padding);
			if (type == 'x') pax = parsePax(data);
			else if (type == 'L') long_name = readString(data, 0, data.length);
			continue;
		}

		var name = readString(header, 0, 100);
		if (readString(header, 257, 5) == 'ustar') {
			var prefix = readString(header, 345, 155);
			if (prefix) name = prefix + '/' + name;
		}
		if (long_name !== null) name = long_name;
		if (pax.path) name = pax.path;
		if (pax.size) {
			if (!pax.size.match(/^\d+$/)) throw new Error("Invalid pax size in archive");
			size = parseInt(pax.size, 10);
			padding = (BLOCK - (size % BLOCK)) % BLOCK;
		}
		long_name = null;
		pax = {};

		var rel = getSafeName(name);
		try {
			if ((type == '0') || (type == '7')) {
				// regular file ('7' is a contiguous file, which is a regular file everywhere)
				if (!rel) throw new Error("Archive contains a file without a name");
				var target = getTargetPath(dest, rel);
				await makeDirs( path.dirname(target) );
				var mode = (readNumber(header, 100, 8) & 0o111) ? 0o755 : 0o644;
				await writeFile(reader, target, name, size, mode);
				await reader.skip(padding);
			}
			else if (type == '5') {
				// a directory has no data, so anything there is skipped
				if (rel) await makeDirs( getTargetPath(dest, rel) );
				await reader.skip(size + padding);
			}
			else {
				var kinds = { '1': "hard link", '2': "symbolic link", '3': "character device", '4': "block device", '6': "FIFO", 'K': "link" };
				throw new Error("Archive entry is a " + (kinds[type] || ("type '" + type + "' entry")) + ", which is not allowed: " + showName(name));
			}
		}
		catch (err) {
			if (RE_CONFLICT_CODE.test(err.code)) throw new Error("Archive entry " + showName(name) + " cannot be created: " + err.code);
			throw err;
		}
	}
}

async function extract(file, dest, limits) {
	// Unpack a .tar.gz file into dest, which must not exist yet.
	// On error the caller removes dest, which may hold a partial tree.
	// The uncompressed archive may hold max_bytes of data, plus a header block
	// and padding for each of max_entries entries.
	dest = path.resolve(dest);
	await fs.promises.mkdir(dest);
	await fs.promises.chmod(dest, 0o755);

	await stream.pipeline(
		fs.createReadStream(file),
		zlib.createGunzip(),
		async function(source) {
			var reader = new Reader( source, limits.max_bytes + (limits.max_entries * 2 * BLOCK) );
			await extractEntries(reader, dest, limits.max_entries);
			await reader.drain();
		}
	);
}

module.exports = {
	extract: extract,
	getSafeName: getSafeName,
	getTargetPath: getTargetPath
};
