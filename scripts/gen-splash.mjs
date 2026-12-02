#!/usr/bin/env node
/**
 * 生成 iOS apple-touch-startup-image 启动图（一套品牌色，浅/深色系统共用，文件名 icons/splash/musicsquare-WxH.png）。
 * 画面来自 scripts/splash-template.html（#boot-splash 的 HTML + 样式），用无头 Chrome 按各机型尺寸截图。
 * 页面里不再放同款 HTML 衔接层（与 MoonTV 一致），避免网页视口与启动图坐标不同导致 logo 跳动。
 *
 * 用法：node scripts/gen-splash.mjs   （需要本机安装 Google Chrome）
 * 改完后 iPhone 上必须删除主屏图标重新"添加到主屏幕"，iOS 只在添加时抓取启动图。
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, statSync, unlinkSync, mkdirSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'scripts', 'splash-template.html'), 'utf8');
const OUT_DIR = process.env.OUT_DIR || join(root, 'icons', 'splash');

const markup = html.match(/<div id="boot-splash"[\s\S]*?<\/svg><\/div><\/div>/);
if (!markup) throw new Error('splash-template.html 中找不到 #boot-splash');

// 与 index.html 中的 <link rel="apple-touch-startup-image"> 一一对应
export const DEVICES = [
  [440, 956, 3], // iPhone 16/17 Pro Max
  [430, 932, 3], // iPhone 14 Pro Max, 15 Plus/Pro Max, 16 Plus
  [428, 926, 3], // iPhone 12/13 Pro Max, 14 Plus
  [420, 912, 3], // iPhone Air
  [414, 896, 3], // iPhone XS Max, 11 Pro Max
  [414, 896, 2], // iPhone XR, 11
  [414, 736, 3], // iPhone 6s/7/8 Plus
  [402, 874, 3], // iPhone 16 Pro, 17, 17 Pro
  [393, 852, 3], // iPhone 14 Pro, 15, 15 Pro, 16
  [390, 844, 3], // iPhone 12/13/14, 16e
  [375, 812, 3], // iPhone X/XS/11 Pro, 12/13 mini
  [375, 667, 2]  // iPhone SE 2/3, 6s/7/8
];

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const style = html.match(/<style>([\s\S]*?)<\/style>/);
if (!style) throw new Error('splash-template.html 中找不到 <style>');

// 复用模板里的样式，只覆盖定位：
// Chrome 窗口最小宽度约 500px，所以画一个 w×h 的固定画布放在左上角，截图后再裁剪到 w×h
const pageFor = (w, h) => `<!doctype html><html><head><meta charset="utf-8">
<style>${style[1]}</style>
<style>
html,body{margin:0;padding:0;overflow:hidden;background:#808080}
#boot-splash{display:flex!important;position:absolute!important;top:0;left:0;right:auto;bottom:auto;width:${w}px;height:${h}px;transition:none}
</style></head><body>${markup[0]}</body></html>`;


const tmp = mkdtempSync(join(tmpdir(), 'ms-splash-'));
const file = join(tmp, 'splash.html');
// 新版无头 Chrome 截图后常不退出：轮询到截图文件写完就结束进程
function shoot(args, out) {
  return new Promise((resolve, reject) => {
    if (existsSync(out)) unlinkSync(out);
    const p = spawn(CHROME, args, { stdio: 'ignore' });
    const started = Date.now();
    let lastSize = -1;
    const timer = setInterval(() => {
      const size = existsSync(out) ? statSync(out).size : 0;
      if (size > 0 && size === lastSize) { clearInterval(timer); p.kill('SIGKILL'); resolve(); }
      else if (Date.now() - started > 30000) { clearInterval(timer); p.kill('SIGKILL'); reject(new Error('截图超时 ' + out)); }
      lastSize = size;
    }, 300);
  });
}

try {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const [w, h, dpr] of DEVICES) {
    const out = join(OUT_DIR, `musicsquare-${w * dpr}x${h * dpr}.png`);
    writeFileSync(file, pageFor(w, h));
    const winW = Math.max(w, 600);
    await shoot([
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${join(tmp, 'profile')}`,
      `--window-size=${winW},${h}`, `--force-device-scale-factor=${dpr}`,
      `--screenshot=${out}`, `file://${file}`
    ], out);
    // 裁剪到设备物理像素尺寸，并去掉 alpha 通道
    execFileSync('python3', ['-c',
      'import sys;from PIL import Image;im=Image.open(sys.argv[1]).convert("RGB");' +
      'im.crop((0,0,int(sys.argv[2]),int(sys.argv[3]))).save(sys.argv[1],optimize=True)',
      out, String(w * dpr), String(h * dpr)]);
    console.log('✓', out.replace(root + '/', ''));
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
