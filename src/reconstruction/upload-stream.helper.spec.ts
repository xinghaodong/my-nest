import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    collectUploadedImagesManifest,
    ensureSafeSubpath,
    isAllowedAerialImage,
    mergeChunkFilesStreaming,
} from './upload-stream.helper';

describe('upload-stream.helper', () => {
    it('should validate aerial image extensions and ignore macOS metadata files', () => {
        expect(isAllowedAerialImage('平遥上行建模航线1/DJI_0001.jpeg')).toBe(true);
        expect(isAllowedAerialImage('IMG_1234.JPG')).toBe(true);
        expect(isAllowedAerialImage('__MACOSX/航线1/._DJI_0001.jpeg')).toBe(false);
        expect(isAllowedAerialImage('航线1/._DJI_0001.jpg')).toBe(false);
        expect(isAllowedAerialImage('readme.txt')).toBe(false);
    });

    it('should prevent Zip-Slip / path traversal in ensureSafeSubpath', () => {
        const base = path.resolve(os.tmpdir(), 'recon-safe-test');
        expect(ensureSafeSubpath(base, '../../etc/passwd')).toBeNull();
        expect(ensureSafeSubpath(base, 'a/../../outside.jpg')).toBeNull();
        expect(ensureSafeSubpath(base, 'dir\0bad/a.jpg')).toBeNull();

        const safe = ensureSafeSubpath(base, '/平遥上行建模航线1\\DJI_0001.jpeg');
        expect(safe).toBe(path.join(base, '平遥上行建模航线1', 'DJI_0001.jpeg'));
    });

    it('should merge chunk parts sequentially and collect image manifest', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-chunk-test-'));
        try {
            const chunkDir = path.join(tmpRoot, 'chunks');
            fs.mkdirSync(chunkDir, { recursive: true });
            fs.writeFileSync(path.join(chunkDir, '0.part'), Buffer.from('HELLO-'));
            fs.writeFileSync(path.join(chunkDir, '1.part'), Buffer.from('WORLD-'));
            fs.writeFileSync(path.join(chunkDir, '2.part'), Buffer.from('ZIP'));

            const mergedPath = path.join(tmpRoot, 'out', 'package.zip');
            await mergeChunkFilesStreaming(chunkDir, 3, mergedPath);
            expect(fs.readFileSync(mergedPath, 'utf-8')).toBe('HELLO-WORLD-ZIP');

            await expect(mergeChunkFilesStreaming(chunkDir, 4, mergedPath)).rejects.toThrow('缺少第 4/4 号分片文件');

            const imagesDir = path.join(tmpRoot, 'images');
            fs.mkdirSync(path.join(imagesDir, '航线1'), { recursive: true });
            fs.writeFileSync(path.join(imagesDir, '航线1', 'a.jpeg'), Buffer.alloc(128, 1));
            fs.writeFileSync(path.join(imagesDir, '航线1', 'ignore.json'), Buffer.from('{}'));

            const manifest = collectUploadedImagesManifest(imagesDir);
            expect(manifest).toEqual([{ relativePath: '航线1/a.jpeg', size: 128 }]);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
