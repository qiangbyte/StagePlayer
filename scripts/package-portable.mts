// Windows 免安装包与发布附件分开存放，防止上传或打包个人数据。
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {sha256, verifiedBuild} from './release-files.mts';

const root = process.cwd();
const build = verifiedBuild(root,{portable:true,requireSongs:process.argv.includes('--require-songs')});
const dir = path.join(root,'release-upload');
fs.mkdirSync(dir,{recursive:true});
const name = 'StagePlayer-v'+build.version+'-win64-portable.zip';
const dest = path.join(dir,name);
const temp = dest+'.'+process.pid+'.tmp';
const entries = Object.entries(build.files!).map(([name,file])=>({name,file,hash:build.portable![name]}));

const zip = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$files = ConvertFrom-Json $env:SP_ENTRIES
$out = [IO.Compression.ZipFile]::Open($env:SP_TEMP_ZIP,'Create')
try {
  foreach ($f in $files) {
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($out,$f.file,$f.name)
  }
} finally { $out.Dispose() }
$archive = [IO.Compression.ZipFile]::OpenRead($env:SP_TEMP_ZIP)
$sha = [Security.Cryptography.SHA256]::Create()
try {
  if ($archive.Entries.Count -ne $files.Count) { throw 'Unexpected file count' }
  foreach ($f in $files) {
    $stream = $archive.GetEntry($f.name).Open()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') }
    finally { $stream.Dispose() }
    if ($hash -ne $f.hash) { throw ('Checksum mismatch ' + $f.name) }
  }
} finally { $sha.Dispose(); $archive.Dispose() }
`;
try {
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',zip],{
    stdio:'inherit',env:{...process.env,SP_TEMP_ZIP:temp,SP_ENTRIES:JSON.stringify(entries)}
  });
  fs.renameSync(temp,dest);
} finally {
  if (fs.existsSync(temp)) fs.unlinkSync(temp);
}
fs.writeFileSync(dest+'.sha256',sha256(dest)+'  '+name+'\n');
console.log('已逐项校验免安装包',dest);
console.log(build.songs ? '含内置离线诗歌库' : '未验证内置离线诗歌库');
