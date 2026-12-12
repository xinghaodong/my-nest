import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as yauzl from 'yauzl';

const ALLOWED_IMAGE_RE = /\.(jpe?g)$/i;

/**
 * 判断文件是否为有效的航拍 JPG/JPEG 图片（自动过滤 macOS __MACOSX 与 AppleDouble 隐藏文件）
 */
export function isAllowedAerialImage(entryName: string): boolean {
    if (!entryName) return false;
    const normalized = entryName.replace(/\\/g, '/');
    if (normalized.includes('__MACOSX/') || normalized.startsWith('__MACOSX')) return false;
    const base = path.posix.basename(normalized);
    if (!base || base.startsWith('._')) return false;
    return ALLOWED_IMAGE_RE.test(base);
}

/**
 * 校验并解析相对路径，严格防止路径穿越（Zip-Slip / `..`）
 */
export function ensureSafeSubpath(baseDir: string, relativePath: string): string | null {
    if (!relativePath || relativePath.includes('\0')) return null;
    const cleaned = relativePath
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .split('/')
        .filter((seg) => seg && seg !== '.')
        .join('/');
    if (!cleaned) return null;
    const segments = cleaned.split('/');
    if (segments.some((seg) => seg === '..')) return null;

    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...segments);
    if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
        return null;
    }
    return resolvedTarget;
}

/**
 * 原子化跨目录/跨磁盘移动文件（优先 rename，跨盘 EXDEV 时流式拷贝后删除源文件）
 */
export async function safeMoveFile(srcPath: string, destPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpDest = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    try {
        try {
            fs.renameSync(srcPath, tmpDest);
        } catch (err: any) {
            if (err?.code === 'EXDEV') {
                await pipeline(fs.createReadStream(srcPath), fs.createWriteStream(tmpDest));
                try {
                    fs.unlinkSync(srcPath);
                } catch {}
            } else {
                throw err;
            }
        }
        fs.renameSync(tmpDest, destPath);
    } catch (err) {
        try {
            if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
        } catch {}
        throw err;
    }
}

/**
 * 基于 yauzl 流式解压 ZIP 中的航拍 JPG/JPEG 图片，恒定低内存开销（支持 >2GB / Zip64）
 */
export function extractZipStreaming(
    zipPath: string,
    destDir: string,
    onProgress?: (extractedCount: number, entryCount: number) => void,
): Promise<number> {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(destDir, { recursive: true });

        yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true }, (openErr, zipfile) => {
            if (openErr || !zipfile) {
                return reject(openErr || new Error('无法打开 ZIP 压缩包'));
            }

            let extractedCount = 0;
            let settled = false;
            const totalEntries = zipfile.entryCount || 0;

            const fail = (err: Error) => {
                if (settled) return;
                settled = true;
                try {
                    zipfile.close();
                } catch {}
                reject(err);
            };

            zipfile.on('error', (err) => fail(err));

            zipfile.on('entry', (entry: yauzl.Entry) => {
                if (settled) return;

                // 目录或非目标航拍图片直接跳到下一条，不耗内存
                if (/\/$/.test(entry.fileName) || !isAllowedAerialImage(entry.fileName)) {
                    zipfile.readEntry();
                    return;
                }

                const targetPath = ensureSafeSubpath(destDir, entry.fileName);
                if (!targetPath) {
                    zipfile.readEntry();
                    return;
                }

                fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                const tmpTarget = `${targetPath}.extracting`;

                zipfile.openReadStream(entry, (streamErr, readStream) => {
                    if (streamErr || !readStream) {
                        return fail(streamErr || new Error(`读取压缩包条目失败: ${entry.fileName}`));
                    }

                    const writeStream = fs.createWriteStream(tmpTarget);
                    let entryFailed = false;

                    const abortEntry = (err: Error) => {
                        if (entryFailed) return;
                        entryFailed = true;
                        readStream.destroy();
                        writeStream.destroy();
                        try {
                            if (fs.existsSync(tmpTarget)) fs.unlinkSync(tmpTarget);
                        } catch {}
                        fail(err);
                    };

                    readStream.on('error', abortEntry);
                    writeStream.on('error', abortEntry);
                    writeStream.on('finish', () => {
                        if (entryFailed || settled) return;
                        try {
                            fs.renameSync(tmpTarget, targetPath);
                        } catch (renameErr: any) {
                            return abortEntry(renameErr);
                        }
                        extractedCount += 1;
                        if (onProgress && (extractedCount % 25 === 0 || extractedCount === 1)) {
                            onProgress(extractedCount, totalEntries);
                        }
                        zipfile.readEntry();
                    });

                    readStream.pipe(writeStream);
                });
            });

            zipfile.on('end', () => {
                if (settled) return;
                settled = true;
                resolve(extractedCount);
            });

            zipfile.readEntry();
        });
    });
}

/**
 * 扫描目录收集已落盘航拍相片清单（用于文件夹直传断点续传比对跳过）
 */
export function collectUploadedImagesManifest(
    imagesDir: string,
): Array<{ relativePath: string; size: number }> {
    const list: Array<{ relativePath: string; size: number }> = [];
    if (!fs.existsSync(imagesDir)) return list;

    const walk = (dir: string) => {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (isAllowedAerialImage(entry.name)) {
                try {
                    const stat = fs.statSync(fullPath);
                    const rel = path.relative(imagesDir, fullPath).replace(/\\/g, '/');
                    list.push({ relativePath: rel, size: stat.size });
                } catch {}
            }
        }
    };

    walk(imagesDir);
    return list;
}

/**
 * 将磁盘上的切片 (.part) 顺序流式合并为完整 ZIP 包（零大内存占用）
 */
export async function mergeChunkFilesStreaming(
    chunkDir: string,
    totalChunks: number,
    destZipPath: string,
): Promise<void> {
    if (!Number.isInteger(totalChunks) || totalChunks <= 0) {
        throw new Error('无效的分片总数');
    }

    for (let i = 0; i < totalChunks; i++) {
        const partPath = path.join(chunkDir, `${i}.part`);
        if (!fs.existsSync(partPath)) {
            throw new Error(`缺少第 ${i + 1}/${totalChunks} 号分片文件，无法合并`);
        }
    }

    fs.mkdirSync(path.dirname(destZipPath), { recursive: true });
    const tmpZip = `${destZipPath}.merging-${Date.now()}`;
    const writeStream = fs.createWriteStream(tmpZip);

    try {
        for (let i = 0; i < totalChunks; i++) {
            const partPath = path.join(chunkDir, `${i}.part`);
            await new Promise<void>((resolve, reject) => {
                const rs = fs.createReadStream(partPath);
                rs.on('error', reject);
                writeStream.on('error', reject);
                rs.on('end', () => {
                    writeStream.off('error', reject);
                    resolve();
                });
                rs.pipe(writeStream, { end: false });
            });
        }

        await new Promise<void>((resolve, reject) => {
            writeStream.on('error', reject);
            writeStream.end(() => resolve());
        });

        fs.renameSync(tmpZip, destZipPath);
    } catch (err) {
        writeStream.destroy();
        try {
            if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
        } catch {}
        throw err;
    }
}

/**
 * 清理过期的临时分片/Multer 缓存目录（默认超过 48 小时）
 */
export function cleanupStaleTmpUploads(reconstructionRootDir: string, maxAgeMs = 48 * 3600 * 1000): number {
    let cleaned = 0;
    const now = Date.now();
    for (const sub of ['chunks', 'tmp-multers']) {
        const dir = path.join(reconstructionRootDir, sub);
        if (!fs.existsSync(dir)) continue;
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                const target = path.join(dir, entry.name);
                try {
                    const stat = fs.statSync(target);
                    if (now - stat.mtimeMs > maxAgeMs) {
                        fs.rmSync(target, { recursive: true, force: true });
                        cleaned += 1;
                    }
                } catch {}
            }
        } catch {}
    }
    return cleaned;
}
