// The index's metadata layout: packs, their folders and files from meta.json, and a 32-byte id per sample.

/** samples layout from the parsed meta.json and uuid bytes. Samples nest pack > folder > file, in fid order. */
export function loadMeta(meta, uuids) {
  const n = uuids.length / 32, file = new Array(n), pack = new Uint32Array(n), folder = new Uint32Array(n);
  const folders = [], folderStart = [0];
  let fid = 0;
  meta.packs.forEach((p, pi) => {
    for (const fo of p.folders) {
      const g = folders.length;
      folders.push(fo.path);
      for (const row of fo.files) { file[fid] = row; pack[fid] = pi; folder[fid] = g; fid++; }
      folderStart.push(fid);
    }
  });
  const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
  return {
    catalog: meta.catalog, packs: meta.packs, file, pack, folder, folders, folderStart: Uint32Array.from(folderStart),
    uuidHex(f) { let s = ""; for (let i = 0; i < 32; i++) s += HEX[uuids[f * 32 + i]]; return s; },
  };
}

/** Lengths (varint per file) -> offsets (n + 1). */
export function lengthsToOffsets(bytes, n) {
  const off = new Uint32Array(n + 1);
  for (let i = 0, p = 0; i < n; i++) {
    let v = 0, sh = 0, b;
    do { b = bytes[p++]; v |= (b & 127) << sh; sh += 7; } while (b & 128);
    off[i + 1] = off[i] + v;
  }
  return off;
}
