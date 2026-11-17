/**
 * 移动端收件引导的纯逻辑测试（平台识别 + 媒体判定 + 文案分流）。
 * 抽取成纯函数就是为了让这类判断不依赖浏览器也能验。
 * 运行：npm run test:save-hint
 */
import {
  detectSavePlatform,
  hasMediaFiles,
  saveHintKeys,
} from '../apps/web/src/lib/save-hint.ts';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    fail += 1;
    console.log(`  \x1b[31m✗\x1b[0m ${name} ${extra}`);
  }
}

console.log('\n移动端收件引导测试\n');

// 平台识别
check('iPhone → ios', detectSavePlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)') === 'ios');
check('iPad → ios', detectSavePlatform('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)') === 'ios');
// iPadOS 13+ 伪装成 Mac，但带触摸点
check('iPadOS 伪装 Mac + 触摸 → ios', detectSavePlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 5) === 'ios');
check('真 Mac 无触摸 → desktop', detectSavePlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', 0) === 'desktop');
check('Android → android', detectSavePlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile') === 'android');
check('Windows 桌面 → desktop', detectSavePlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)') === 'desktop');

// 媒体判定
check('图片扩展名 → 有媒体', hasMediaFiles([{ name: '照片.HEIC' }]) === true);
check('视频扩展名 → 有媒体', hasMediaFiles([{ name: 'clip.MP4' }]) === true);
check('MIME image/* → 有媒体', hasMediaFiles([{ name: 'noext', mime: 'image/png' }]) === true);
check('纯文档 → 无媒体', hasMediaFiles([{ name: '合同.pdf', mime: 'application/pdf' }]) === false);

// 文案 key 分流（组件再按当前 locale 把 key 翻成文案）
check('桌面 → 空文案', saveHintKeys('desktop', true).length === 0);
check('iOS + 图片 → 选媒体 key', saveHintKeys('ios', true).includes('receive.saveHint.iosMedia'));
check('iOS + 文档 → 选文件 key', saveHintKeys('ios', false).includes('receive.saveHint.iosFile'));
check('Android + 图片 → 选媒体 key', saveHintKeys('android', true).includes('receive.saveHint.androidMedia'));
check('Android + 文档 → 选文件 key', saveHintKeys('android', false).includes('receive.saveHint.androidFile'));

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
if (fail > 0) process.exit(1);
