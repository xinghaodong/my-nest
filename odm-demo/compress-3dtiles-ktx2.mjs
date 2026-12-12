/**
 * ========================================================================
 * 文件名称: compress-3dtiles-ktx2.mjs
 * 功能说明:
 *   对 ODM 产出的 3D Tiles 做离线后处理，把模型瓦片压成 KTX2(BasisU) + Meshopt：
 *   1. 用 3d-tiles-tools upgrade 把 3D Tiles 1.0 (b3dm) 升级为 1.1 (glb)；
 *   2. 用原生 C++ 版 gltfpack 批量压缩：
 *      -tc 纹理转 KTX2(BasisU)，-cc Meshopt 几何压缩，
 *      -noq 禁用量化（防分块接缝开裂），-kn 保留节点层级（防破坏 RTC 根平移）；
 *   3. 只读取输入目录，结果写入全新输出目录，绝不覆盖原成果。
 *
 * 用法:
 *   node odm-demo/compress-3dtiles-ktx2.mjs \
 *     --input  uploads/models/<uuid>/3d_tiles/model \
 *     --output uploads/models/<uuid>/3d_tiles/model_ktx2 \
 *     [--concurrency 3] [--mode etc1s|uastc] [--gltfpackBin <path>]
 *
 * 原生 gltfpack 查找顺序:
 *   --gltfpackBin > 环境变量 GLTFPACK_BIN > 本脚本目录 bin/gltfpack(.exe) > 系统 PATH
 *   严禁使用 npm 的 WASM 版 gltfpack。
 * ========================================================================
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_MODE = 'etc1s';
const TILES_TOOLS_PKG = '3d-tiles-tools@0.5.4';

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

/** 递归统计目录总字节数 */
function dirSizeBytes(dir) {
    if (!fs.existsSync(dir)) return 0;
    let total = 0;
    const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (entry.isFile()) total += fs.statSync(p).size;
        }
    };
    walk(dir);
    return total;
}

/** 递归收集目录下所有文件 */
function collectFiles(dir, filter) {
    const files = [];
    if (!fs.existsSync(dir)) return files;
    const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.')) walk(p);
            } else if (entry.isFile() && (!filter || filter(p))) {
                files.push(p);
            }
        }
    };
    walk(dir);
    return files;
}

/** 递归收集所有 tileset.json */
function collectTilesetFiles(dir) {
    return collectFiles(dir, (p) => path.basename(p) === 'tileset.json');
}

/** 从 tileset.json 中递归收集 content.uri */
function collectContentUris(tilesetJson) {
    const uris = [];
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        const content = node.content;
        if (typeof content === 'string') uris.push(content);
        else if (content && typeof content.uri === 'string') uris.push(content.uri);
        for (const child of node.children || []) walk(child);
    };
    walk(tilesetJson.root);
    return uris;
}

/** 运行子进程，非 0 退出码抛错 */
function runCommand(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d.toString()));
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(`${command} 退出码 ${code}: ${(stderr || stdout).slice(-800)}`));
        });
    });
}

/** 解析命令行参数 */
function parseArgs(argv) {
    const args = { concurrency: DEFAULT_CONCURRENCY, mode: DEFAULT_MODE };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        const val = argv[i + 1];
        if (key === '--input') args.input = val, i++;
        else if (key === '--output') args.output = val, i++;
        else if (key === '--concurrency') args.concurrency = Number(val), i++;
        else if (key === '--mode') args.mode = val, i++;
        else if (key === '--gltfpackBin') args.gltfpackBin = val, i++;
        else if (key === '--help' || key === '-h') args.help = true;
    }
    return args;
}

// ---------------------------------------------------------------------------
// gltfpack 定位与能力预检
// ---------------------------------------------------------------------------

/** 按优先级定位原生 gltfpack，返回可执行文件路径 */
function resolveGltfpackBin(explicit) {
    const candidates = [
        explicit,
        process.env.GLTFPACK_BIN,
        path.join(__dirname, 'bin', IS_WIN ? 'gltfpack.exe' : 'gltfpack'),
    ].filter(Boolean);

    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) return candidate;
    }

    // 回退到系统 PATH
    try {
        const which = IS_WIN ? 'where' : 'which';
        const out = execFileSync(which, ['gltfpack'], { encoding: 'utf8' })
            .trim()
            .split(/\r?\n/)[0];
        if (out && fs.existsSync(out)) return out;
    } catch {
        // 忽略，走统一报错
    }

    throw new Error(
        '未找到原生 C++ 版 gltfpack。请下载 meshoptimizer Release 的 gltfpack 可执行文件，' +
            '放入 odm-demo/bin/，或通过 --gltfpackBin / 环境变量 GLTFPACK_BIN 指定。' +
            '禁止使用 npm 的 WASM 版。',
    );
}

/** 读取 glb 的 JSON chunk */
function readGlbJson(glbPath) {
    const buf = fs.readFileSync(glbPath);
    if (buf.toString('utf8', 0, 4) !== 'glTF') throw new Error(`不是合法 glb: ${glbPath}`);
    const chunkLength = buf.readUInt32LE(12);
    const chunkType = buf.toString('utf8', 16, 20);
    if (chunkType !== 'JSON') throw new Error(`glb 首个 chunk 不是 JSON: ${glbPath}`);
    return JSON.parse(buf.toString('utf8', 20, 20 + chunkLength));
}

/**
 * 用单个 glb 预检 gltfpack 是否内置 BasisU：
 * 压缩后 extensionsUsed 必须包含 KHR_texture_basisu，否则立即中止。
 */
async function verifyBasisuCapability(gltfpackBin, sampleGlb, mode) {
    const probeDir = path.join(__dirname, '.probe');
    fs.mkdirSync(probeDir, { recursive: true });
    const probeOut = path.join(probeDir, `probe-${Date.now()}.glb`);
    const args = ['-i', sampleGlb, '-o', probeOut, '-tc'];
    if (mode === 'uastc') args.push('-tu');
    args.push('-cc', '-noq', '-kn');

    try {
        await runCommand(gltfpackBin, args);
        const json = readGlbJson(probeOut);
        const used = json.extensionsUsed || [];
        if (!used.includes('KHR_texture_basisu')) {
            throw new Error(
                `gltfpack 预检失败：输出未包含 KHR_texture_basisu（extensionsUsed=${JSON.stringify(used)}）。` +
                    '当前二进制可能不含 BasisU 编码器，已停止，不退回 WASM 版。',
            );
        }
        return;
    } finally {
        try {
            fs.rmSync(probeDir, { recursive: true, force: true });
        } catch {
            // 忽略清理失败
        }
    }
}

// ---------------------------------------------------------------------------
// 3D Tiles 1.0 -> 1.1 升级
// ---------------------------------------------------------------------------

/**
 * ODM/Obj2Tiles 会输出 `"children": null` / `"content": null`，
 * 3d-tiles-tools 的 upgrade 在遍历时会对 null.children 取 length 而崩溃。
 * 升级前统一剔除这些 null 字段。
 */
function sanitizeTilesetJson(filePath) {
    const json = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    let removed = 0;
    const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        for (const key of ['children', 'content', 'contents']) {
            if (key in node && node[key] === null) {
                delete node[key];
                removed++;
            }
        }
        if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(json.root);
    fs.writeFileSync(filePath, JSON.stringify(json));
    return removed;
}

/** 复制整个目录到临时工作区并清理所有 tileset.json；返回清理掉的 null 字段数 */
function prepareUpgradeWorkspace(inputDir, workDir) {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.cpSync(inputDir, workDir, { recursive: true, force: true });

    let removed = 0;
    for (const tilesetPath of collectTilesetFiles(workDir)) {
        removed += sanitizeTilesetJson(tilesetPath);
    }
    return removed;
}

/** 调用 3d-tiles-tools upgrade 升级到 1.1 */
async function upgradeTileset(inputDir, outputDir) {
    const npx = IS_WIN ? 'npx.cmd' : 'npx';
    const args = [
        '--yes',
        TILES_TOOLS_PKG,
        'upgrade',
        '-i',
        inputDir,
        '-o',
        outputDir,
        '--targetVersion',
        '1.1',
    ];
    // Windows 下 .cmd 必须经 shell 执行，含空格的路径补引号
    const finalArgs = IS_WIN ? args.map((a) => (/\s/.test(a) && !a.startsWith('"') ? `"${a}"` : a)) : args;
    await runCommand(npx, finalArgs, { shell: IS_WIN });

    // 3d-tiles-tools 异常时可能退出码仍为 0，必须校验输出确实生成
    if (!fs.existsSync(path.join(outputDir, 'tileset.json'))) {
        throw new Error(
            `3d-tiles-tools upgrade 未生成 tileset.json（输入可能含 null 节点或格式异常）: ${inputDir}`,
        );
    }
}

/**
 * 修复 submodel 下冗余子 tileset 的引用：根 tileset 已把 b3dm 文件转为 glb，
 * 子 tileset 只需把 content.uri 的 .b3dm 后缀改为 .glb，并把 asset.version 升到 1.1。
 */
function rewriteSubTilesetUris(rootDir) {
    const resolvedRoot = path.resolve(rootDir);
    let tilesets = 0;
    let uris = 0;

    for (const tilesetPath of collectTilesetFiles(rootDir)) {
        if (path.dirname(path.resolve(tilesetPath)) === resolvedRoot) continue; // 跳过根 tileset

        const json = JSON.parse(fs.readFileSync(tilesetPath, 'utf8'));
        let changed = 0;
        const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            const content = node.content;
            if (content && typeof content === 'object' && typeof content.uri === 'string' && /\.b3dm$/i.test(content.uri)) {
                content.uri = content.uri.replace(/\.b3dm$/i, '.glb');
                changed++;
            } else if (typeof content === 'string' && /\.b3dm$/i.test(content)) {
                node.content = content.replace(/\.b3dm$/i, '.glb');
                changed++;
            }
            if (Array.isArray(node.children)) node.children.forEach(walk);
        };
        walk(json.root);

        if (json.asset) json.asset.version = '1.1';
        if (changed > 0) {
            fs.writeFileSync(tilesetPath, JSON.stringify(json));
            tilesets++;
            uris += changed;
        }
    }

    return { tilesets, uris };
}

/**
 * 校验升级结果：所有 tileset.json 不应再引用 .b3dm，
 * 引用的 .glb 文件必须真实存在。
 */
function validateUpgradedTilesets(outputDir) {
    const tilesetFiles = collectTilesetFiles(outputDir);
    const result = { tilesets: tilesetFiles.length, glbRefs: 0, b3dmRefs: 0, missing: [], b3dmOwners: [] };

    for (const tilesetPath of tilesetFiles) {
        const json = JSON.parse(fs.readFileSync(tilesetPath, 'utf8'));
        const baseDir = path.dirname(tilesetPath);
        for (const rawUri of collectContentUris(json)) {
            if (!rawUri || /^(https?:|data:|blob:)/i.test(rawUri)) continue;
            const cleanUri = decodeURIComponent(rawUri.split('?')[0]);
            if (cleanUri.endsWith('.b3dm')) {
                result.b3dmRefs++;
                result.b3dmOwners.push(tilesetPath);
            } else if (cleanUri.endsWith('.glb')) {
                result.glbRefs++;
                if (!fs.existsSync(path.join(baseDir, cleanUri))) {
                    result.missing.push(path.join(baseDir, cleanUri));
                }
            }
        }
    }

    return result;
}

// ---------------------------------------------------------------------------
// 批量压缩
// ---------------------------------------------------------------------------

/** 从路径中提取 submodel_xxxx 分组名 */
function groupOf(filePath) {
    const match = filePath.match(/submodel_\d+/i);
    return match ? match[0] : 'root';
}

/** 并发池 */
async function runPool(items, limit, worker) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++;
            await worker(items[index], index);
        }
    });
    await Promise.all(workers);
}

/** 压缩单个 glb，先写临时文件再原子替换 */
async function compressOneGlb(gltfpackBin, glbPath, mode) {
    const tmpOut = `${glbPath}.ktx2.tmp.glb`;
    const args = ['-i', glbPath, '-o', tmpOut, '-tc'];
    if (mode === 'uastc') args.push('-tu');
    args.push('-cc', '-noq', '-kn');

    try {
        await runCommand(gltfpackBin, args);
        fs.renameSync(tmpOut, glbPath);
    } finally {
        if (fs.existsSync(tmpOut)) {
            try {
                fs.rmSync(tmpOut);
            } catch {
                // 忽略
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 主流程（可复用 API）
// ---------------------------------------------------------------------------

/**
 * 将 3D Tiles 模型目录离线压缩为 KTX2 + Meshopt。
 * @param {object} options
 * @param {string} options.inputDir   原始 3d_tiles/model 目录（只读）
 * @param {string} options.outputDir  输出目录（必须不存在，防覆盖）
 * @param {string} [options.gltfpackBin] 原生 gltfpack 路径
 * @param {number} [options.concurrency=3] 并发数
 * @param {'etc1s'|'uastc'} [options.mode='etc1s'] 纹理编码模式
 * @returns {Promise<{totalFiles:number,failedFiles:number,beforeBytes:number,afterBytes:number,elapsedMs:number}>}
 */
export async function compressTilesetToKtx2({
    inputDir,
    outputDir,
    gltfpackBin,
    concurrency = DEFAULT_CONCURRENCY,
    mode = DEFAULT_MODE,
}) {
    const startedAt = Date.now();

    if (!inputDir || !fs.existsSync(inputDir)) throw new Error(`输入目录不存在: ${inputDir}`);
    if (!fs.existsSync(path.join(inputDir, 'tileset.json'))) {
        throw new Error(`输入目录不是 3D Tiles 根目录（缺少 tileset.json）: ${inputDir}`);
    }
    if (path.resolve(inputDir) === path.resolve(outputDir)) {
        throw new Error('输出目录不能与输入目录相同，严禁覆盖原始成果');
    }
    if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
        throw new Error(`输出目录已存在且非空，拒绝覆盖: ${outputDir}`);
    }
    if (!['etc1s', 'uastc'].includes(mode)) throw new Error(`不支持的纹理模式: ${mode}`);

    const bin = resolveGltfpackBin(gltfpackBin);
    const beforeBytes = dirSizeBytes(inputDir);

    console.log('==============================================');
    console.log('🚀 3D Tiles → KTX2(BasisU) + Meshopt 离线后处理');
    console.log(`📥 输入目录: ${inputDir}`);
    console.log(`📤 输出目录: ${outputDir}`);
    console.log(`🛠  gltfpack: ${bin}`);
    console.log(`⚙️  模式: ${mode} | 并发: ${concurrency}`);
    console.log('==============================================\n');

    // 1. 升级为 3D Tiles 1.1（b3dm -> glb）
    console.log('步骤 [1/3]: 升级 3D Tiles 1.0 → 1.1（b3dm → glb）...');
    fs.mkdirSync(path.dirname(outputDir), { recursive: true });
    // 3d-tiles-tools 无法处理 null children/content，先在临时工作区清理再升级
    const upgradeWorkDir = path.join(path.dirname(outputDir), `.upgrade-work-${Date.now()}`);
    try {
        const removedNullFields = prepareUpgradeWorkspace(inputDir, upgradeWorkDir);
        console.log(`✔ 升级工作区已准备（清理 ${removedNullFields} 处 null 节点字段）`);
        await upgradeTileset(upgradeWorkDir, outputDir);
    } finally {
        fs.rmSync(upgradeWorkDir, { recursive: true, force: true });
    }

    let validation = validateUpgradedTilesets(outputDir);
    if (validation.b3dmRefs > 0) {
        // 根 tileset 已把所有 b3dm 文件原地转为 glb，但 submodel 下的冗余子 tileset.json
        // 仍引用 .b3dm（根 tileset 不引用它们）。此处只修复引用后缀，不再二次转换文件。
        console.log(`⚠️ 检测到 ${validation.b3dmRefs} 处 .b3dm 引用，修复子 tileset 引用...`);
        const fixed = rewriteSubTilesetUris(outputDir);
        console.log(`✔ 已修复 ${fixed.tilesets} 个子 tileset，共 ${fixed.uris} 处引用`);
        validation = validateUpgradedTilesets(outputDir);
    }

    if (validation.b3dmRefs > 0) {
        throw new Error(`升级后仍有 ${validation.b3dmRefs} 处 .b3dm 引用，已停止`);
    }
    if (validation.missing.length > 0) {
        throw new Error(`升级后存在 ${validation.missing.length} 个缺失的 .glb 引用，例如: ${validation.missing[0]}`);
    }
    console.log(
        `✔ 升级完成: ${validation.tilesets} 个 tileset.json，${validation.glbRefs} 个 .glb 引用全部有效\n`,
    );

    // 2. 定位所有 glb 并按 submodel 分组
    const glbFiles = collectFiles(outputDir, (p) => p.endsWith('.glb'));
    if (glbFiles.length === 0) throw new Error('输出目录中没有找到任何 .glb 文件');
    console.log(`步骤 [2/3]: 共发现 ${glbFiles.length} 个 .glb 待压缩（并发 ${concurrency}）...`);

    // 3. 单文件预检 BasisU 能力
    console.log('步骤 [2.5/3]: 单文件预检 gltfpack BasisU 能力...');
    await verifyBasisuCapability(bin, glbFiles[0], mode);
    console.log('✔ 预检通过: 输出包含 KHR_texture_basisu\n');

    // 4. 批量压缩
    console.log('步骤 [3/3]: 批量压缩...');
    const groups = new Map();
    for (const file of glbFiles) {
        const group = groupOf(file);
        if (!groups.has(group)) groups.set(group, { total: 0, done: 0, failed: 0, startedAt: Date.now() });
        groups.get(group).total++;
    }

    let failedFiles = 0;
    let completed = 0;
    const total = glbFiles.length;

    await runPool(glbFiles, concurrency, async (file) => {
        const group = groupOf(file);
        const state = groups.get(group);
        try {
            await compressOneGlb(bin, file, mode);
            state.done++;
        } catch (err) {
            state.failed++;
            failedFiles++;
            console.error(`  ✗ [${group}] ${path.basename(file)} 压缩失败: ${err.message}`);
        }
        completed++;
        const groupRatio = Math.floor((state.done + state.failed) / state.total * 10) * 10;
        const lastRatio = state._lastRatio ?? -1;
        if (groupRatio !== lastRatio && groupRatio % 20 === 0) {
            state._lastRatio = groupRatio;
            console.log(
                `  [${group}] ${state.done + state.failed}/${state.total} (${groupRatio}%)，全局 ${completed}/${total}`,
            );
        }
    });

    for (const [group, state] of groups) {
        const seconds = ((Date.now() - state.startedAt) / 1000).toFixed(1);
        console.log(
            `✔ [${group}] 完成 ${state.done}/${state.total}，失败 ${state.failed}，耗时 ${seconds}s`,
        );
    }

    const afterBytes = dirSizeBytes(outputDir);
    const elapsedMs = Date.now() - startedAt;

    console.log('\n==============================================');
    console.log('📊 压缩结果');
    console.log(`  文件总数: ${total}`);
    console.log(`  失败数:   ${failedFiles}`);
    console.log(`  压缩前:   ${(beforeBytes / 1048576).toFixed(1)} MB`);
    console.log(`  压缩后:   ${(afterBytes / 1048576).toFixed(1)} MB`);
    console.log(`  总耗时:   ${(elapsedMs / 1000).toFixed(1)}s`);
    console.log('==============================================');

    if (failedFiles > 0) {
        throw Object.assign(
            new Error(`有 ${failedFiles} 个文件压缩失败，输出目录已保留供排查: ${outputDir}`),
            { totalFiles: total, failedFiles, beforeBytes, afterBytes, elapsedMs },
        );
    }

    return { totalFiles: total, failedFiles, beforeBytes, afterBytes, elapsedMs };
}

// ---------------------------------------------------------------------------
// CLI 入口
// ---------------------------------------------------------------------------

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help || !args.input || !args.output) {
        console.log(`
用法: node odm-demo/compress-3dtiles-ktx2.mjs --input <srcDir> --output <outDir> [options]

选项:
  --input <dir>          原始 3d_tiles/model 目录（只读）
  --output <dir>         输出目录（必须不存在或为空，严禁覆盖原成果）
  --concurrency <n>      并发数，默认 ${DEFAULT_CONCURRENCY}
  --mode <etc1s|uastc>   纹理编码模式，默认 ${DEFAULT_MODE}
  --gltfpackBin <path>   原生 gltfpack 可执行文件路径（默认自动查找 odm-demo/bin）
`);
        process.exit(args.help ? 0 : 1);
    }

    try {
        await compressTilesetToKtx2({
            inputDir: path.resolve(args.input),
            outputDir: path.resolve(args.output),
            gltfpackBin: args.gltfpackBin,
            concurrency: args.concurrency,
            mode: args.mode,
        });
    } catch (err) {
        console.error(`\n❌ 处理失败: ${err.message}`);
        process.exit(1);
    }
}

const invokedDirectly =
    process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
