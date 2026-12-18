import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildPaths, fileHashes, inspectSongs, portableFiles, recordBuild, verifiedBuild} from './release-files.mts';

// 隔离测试构建，不能改动开发机实际的 target 或发布目录。
delete process.env.CARGO_TARGET_DIR;
const root = fs.mkdtempSync(path.join(os.tmpdir(),'StagePlayer 发布校验-'));
function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,content);
}
try {
  const version = '1.2.3';
  const bundle = {resources:['resources/models/manifest.json']};
  write(path.join(root,'package.json'),JSON.stringify({version}));
  write(path.join(root,'src-tauri/tauri.conf.json'),JSON.stringify({version,productName:'测试',bundle}));
  const build = buildPaths(root);
  const files = portableFiles(root);
  for (const [name,file] of Object.entries(files)) write(file,name);
  write(build.setup,'test installer');
  write(path.join(build.releaseDir,'private.mp4'),'private');
  assert.ok(!Object.hasOwn(files,'private.mp4'));
  assert.throws(()=>verifiedBuild(root),/未找到/);
  recordBuild(root,null,fileHashes(files));
  assert.equal(verifiedBuild(root,{portable:true}).exe,build.exe);
  assert.throws(()=>verifiedBuild(root,{requireSongs:true}),/诗歌库/);
  const songs = path.join(root,'songs.db');
  write(songs,'invalid');
  await assert.rejects(inspectSongs(songs,build.exe),/SQLite/);
  const sqlite = await import('node:sqlite').catch(()=>null);
  if (sqlite) {
    write(songs,'');
    const con = new sqlite.DatabaseSync(songs);
    con.exec(`
      CREATE TABLE song_info (id,authorId,name,lang);
      CREATE TABLE song_content (songId,content);
      CREATE TABLE song_author_info (id,name);
      INSERT INTO song_info VALUES(1,1,'测试',2),(2,1,'測試',1);
      INSERT INTO song_content VALUES(1,'歌词'),(2,'歌詞');
    `);
    con.close();
    await assert.rejects(inspectSongs(songs,build.exe),/SQLite/);
    fs.appendFileSync(build.exe,fs.readFileSync(songs));
    const info = await inspectSongs(songs,build.exe);
    assert.equal(info.count,2);
    recordBuild(root,info,fileHashes(files));
    assert.equal(verifiedBuild(root,{requireSongs:true}).songs!.sha256,info.sha256);
  }
  write(files['DirectML.dll'],'changed');
  assert.throws(()=>verifiedBuild(root,{portable:true}),/DirectML/);
  write(build.sidecar,'old version');
  assert.throws(()=>verifiedBuild(root),/打包记录/);
  console.log('Release checks, offline songs and portable runtime PASS');
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
