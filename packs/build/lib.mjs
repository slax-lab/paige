// Shared helpers: ZIP files without compression, and the plain text of a book page.
import zlib from "node:zlib";

// 1980-01-01 00:00, the first date that ZIP can store. A fixed date keeps the output identical.
const DOS_DATE = 0x21;

// Files are stored without compression, because compressed bytes can differ between zlib versions.
export function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, content] of files) {
    const path = Buffer.from(name);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(0x800, 2);
    fields.writeUInt16LE(DOS_DATE, 8);
    fields.writeUInt32LE(zlib.crc32(data), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(data.length, 18);
    fields.writeUInt16LE(path.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), fields, path, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), fields, tail, path]));
    parts.push(local);
    offset += local.length;
  }
  const size = directory.reduce((sum, entry) => sum + entry.length, 0);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

// Reads only files that zip() made.
export function unzip(buffer) {
  const files = new Map();
  let at = 0;
  while (buffer.readUInt32LE(at) === 0x04034b50) {
    const size = buffer.readUInt32LE(at + 18);
    const nameLength = buffer.readUInt16LE(at + 26);
    const start = at + 30 + nameLength;
    files.set(buffer.toString("utf8", at + 30, start), buffer.subarray(start, start + size));
    at = start + size;
  }
  return files;
}

const entities = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"' };

// All text nodes of the body in order, as docs/spec.md section 3 defines it.
export function plainText(xhtml) {
  const body = xhtml.slice(xhtml.indexOf(">", xhtml.indexOf("<body")) + 1, xhtml.indexOf("</body>"));
  return body.replace(/<[^>]+>/g, "").replace(/&(lt|gt|amp|quot);/g, (entity) => entities[entity]);
}
