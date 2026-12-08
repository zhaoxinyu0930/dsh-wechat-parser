import fs from 'node:fs';
import path from 'node:path';

import { ClipError } from './errors.js';

/**
 * 插件内置脚本（assets/scripts）定位。脚本以本文件所在包的目录为准，
 * 不复制、不改写，保证与包内字节一致。
 */
export function createAssets(packageDir) {
  const scriptsDir = path.join(packageDir, 'assets', 'scripts');

  function scriptPath(scriptName) {
    const full = path.join(scriptsDir, path.basename(scriptName));
    if (!fs.existsSync(full)) {
      throw new ClipError('SCRIPT_MISSING', `插件缺少内置脚本：${full}。请重新安装插件。`);
    }
    return full;
  }

  return { packageDir, scriptsDir, scriptPath };
}
