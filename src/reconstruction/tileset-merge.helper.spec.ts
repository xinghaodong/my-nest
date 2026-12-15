import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    archiveAndMergeSubmodelModels,
    mergeSubmodelTilesets,
    repairArchivedSplitModelTilesetIfNeeded,
} from './tileset-merge.helper';

describe('tileset-merge.helper', () => {
    let tmpRoot: string;

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tileset-merge-test-'));
    });

    afterEach(() => {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    it('merges submodel tilesets with identical root transform and prefixes all child content URIs recursively', () => {
        const sharedTransform = [
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            -1917482, 4711405, 3835026, 1,
        ];

        const sub0Path = path.join(tmpRoot, 's0', 'tileset.json');
        const sub1Path = path.join(tmpRoot, 's1', 'tileset.json');
        fs.mkdirSync(path.dirname(sub0Path), { recursive: true });
        fs.mkdirSync(path.dirname(sub1Path), { recursive: true });

        fs.writeFileSync(
            sub0Path,
            JSON.stringify({
                asset: { version: '1.0' },
                geometricError: 100,
                root: {
                    transform: sharedTransform,
                    boundingVolume: { box: [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 5] },
                    geometricError: 100,
                    refine: 'ADD',
                    content: null,
                    children: [
                        {
                            transform: null,
                            boundingVolume: { box: [0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5] },
                            geometricError: 10,
                            refine: 'REPLACE',
                            content: { uri: 'LOD-2/a.b3dm' },
                            children: [
                                {
                                    content: { uri: './LOD-0/a_detail.b3dm' },
                                    geometricError: 0,
                                },
                            ],
                        },
                    ],
                },
            }),
        );

        fs.writeFileSync(
            sub1Path,
            JSON.stringify({
                asset: { version: '1.0' },
                geometricError: 120,
                root: {
                    transform: sharedTransform,
                    boundingVolume: { box: [20, 0, 5, 10, 0, 0, 0, 10, 0, 0, 0, 5] },
                    geometricError: 120,
                    refine: 'ADD',
                    content: null,
                    children: [
                        {
                            transform: null,
                            boundingVolume: { box: [20, 0, 5, 5, 0, 0, 0, 5, 0, 0, 0, 5] },
                            geometricError: 10,
                            refine: 'REPLACE',
                            content: { uri: 'LOD-2/b.b3dm' },
                            children: [],
                        },
                    ],
                },
            }),
        );

        const targetDir = path.join(tmpRoot, 'merged');
        const res = mergeSubmodelTilesets(targetDir, [
            { name: 'submodel_0000', tilesetPath: sub0Path },
            { name: 'submodel_0001', tilesetPath: sub1Path },
        ]);

        expect(res.submodelCount).toBe(2);
        expect(res.childCount).toBe(2);

        const merged = JSON.parse(fs.readFileSync(res.tilesetPath, 'utf-8'));
        expect(merged.geometricError).toBe(120);
        expect(merged.root.refine).toBe('ADD');
        expect(merged.root.content).toBeUndefined();
        expect(merged.root.transform).toEqual(sharedTransform);
        // Combined X bounds: [-10, 30] -> center 10, halfX 20; Z bounds: [-5, 10] -> center 2.5, halfZ 7.5
        expect(merged.root.boundingVolume.box).toEqual([10, 0, 2.5, 20, 0, 0, 0, 10, 0, 0, 0, 7.5]);
        expect(merged.root.children[0].content.uri).toBe('submodel_0000/LOD-2/a.b3dm');
        expect(merged.root.children[0].children[0].content.uri).toBe('submodel_0000/LOD-0/a_detail.b3dm');
        expect(merged.root.children[1].content.uri).toBe('submodel_0001/LOD-2/b.b3dm');
    });

    it('falls back to wrapping child roots when submodel transforms differ', () => {
        const sub0Path = path.join(tmpRoot, 'd0', 'tileset.json');
        const sub1Path = path.join(tmpRoot, 'd1', 'tileset.json');
        fs.mkdirSync(path.dirname(sub0Path), { recursive: true });
        fs.mkdirSync(path.dirname(sub1Path), { recursive: true });

        fs.writeFileSync(
            sub0Path,
            JSON.stringify({
                asset: { version: '1.0' },
                geometricError: 100,
                root: {
                    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
                    boundingVolume: { box: [0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5] },
                    geometricError: 50,
                    refine: 'ADD',
                    children: [{ content: { uri: 'LOD-0/x.b3dm' } }],
                },
            }),
        );
        fs.writeFileSync(
            sub1Path,
            JSON.stringify({
                asset: { version: '1.0' },
                geometricError: 100,
                root: {
                    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1],
                    boundingVolume: { box: [0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5] },
                    geometricError: 50,
                    refine: 'ADD',
                    children: [{ content: { uri: 'LOD-0/y.b3dm' } }],
                },
            }),
        );

        const targetDir = path.join(tmpRoot, 'merged_diff');
        const res = mergeSubmodelTilesets(targetDir, [
            { name: 'submodel_0000', tilesetPath: sub0Path },
            { name: 'submodel_0001', tilesetPath: sub1Path },
        ]);

        const merged = JSON.parse(fs.readFileSync(res.tilesetPath, 'utf-8'));
        expect(merged.root.transform).toBeUndefined();
        expect(merged.root.children).toHaveLength(2);
        expect(merged.root.refine).toBe('ADD');
        // 两个子块各自 transform 应用后的 AABB 并集: X [-5,105], Y/Z [-5,5]
        expect(merged.root.boundingVolume.box).toEqual([50, 0, 0, 55, 0, 0, 0, 5, 0, 0, 0, 5]);
        expect(merged.root.children[0].transform[12]).toBe(0);
        expect(merged.root.children[1].transform[12]).toBe(100);
        expect(merged.root.children[0].children[0].content.uri).toBe('submodel_0000/LOD-0/x.b3dm');
        expect(merged.root.children[1].children[0].content.uri).toBe('submodel_0001/LOD-0/y.b3dm');
    });

    it('preserves non-empty submodel root.content (including .glb 3D Tiles 1.1) even when transforms match', () => {
        const sharedTransform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1];
        const sub0Path = path.join(tmpRoot, 'g0', 'tileset.json');
        const sub1Path = path.join(tmpRoot, 'g1', 'tileset.json');
        fs.mkdirSync(path.dirname(sub0Path), { recursive: true });
        fs.mkdirSync(path.dirname(sub1Path), { recursive: true });

        fs.writeFileSync(
            sub0Path,
            JSON.stringify({
                asset: { version: '1.1' },
                geometricError: 100,
                root: {
                    transform: sharedTransform,
                    boundingVolume: { box: [0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5] },
                    geometricError: 50,
                    refine: 'REPLACE',
                    content: { uri: 'root_0.glb' },
                    children: [{ content: { uri: 'tiles/0_0.glb' }, geometricError: 10 }],
                },
            }),
        );
        fs.writeFileSync(
            sub1Path,
            JSON.stringify({
                asset: { version: '1.1' },
                geometricError: 100,
                root: {
                    transform: sharedTransform,
                    boundingVolume: { box: [20, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0, 5] },
                    geometricError: 50,
                    refine: 'REPLACE',
                    content: { uri: 'root_1.glb' },
                    children: [{ content: { uri: 'tiles/1_0.glb' }, geometricError: 10 }],
                },
            }),
        );

        const targetDir = path.join(tmpRoot, 'merged_glb');
        const res = mergeSubmodelTilesets(targetDir, [
            { name: 'submodel_0000', tilesetPath: sub0Path },
            { name: 'submodel_0001', tilesetPath: sub1Path },
        ]);

        const merged = JSON.parse(fs.readFileSync(res.tilesetPath, 'utf-8'));
        expect(merged.asset.version).toBe('1.1');
        expect(merged.root.content).toBeUndefined();
        expect(merged.root.children).toHaveLength(2);
        expect(merged.root.children[0].content.uri).toBe('submodel_0000/root_0.glb');
        expect(merged.root.children[0].children[0].content.uri).toBe('submodel_0000/tiles/0_0.glb');
        expect(merged.root.children[1].content.uri).toBe('submodel_0001/root_1.glb');
    });

    it('archives submodels from cache and skips when root model already exists; repairs pre-rescued dirs', async () => {
        const srcDir = path.join(tmpRoot, 'cache');
        const subModelDir = path.join(srcDir, 'submodels', 'submodel_0000', '3d_tiles', 'model');
        fs.mkdirSync(path.join(subModelDir, 'LOD-0'), { recursive: true });
        fs.writeFileSync(path.join(subModelDir, 'LOD-0', 'tile.b3dm'), 'dummy');
        fs.writeFileSync(
            path.join(subModelDir, 'tileset.json'),
            JSON.stringify({
                asset: { version: '1.0' },
                geometricError: 100,
                root: {
                    boundingVolume: { box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
                    geometricError: 100,
                    refine: 'ADD',
                    children: [{ content: { uri: 'LOD-0/tile.b3dm' } }],
                },
            }),
        );

        const destDir = path.join(tmpRoot, 'archived', '3d_tiles', 'model');
        const result = await archiveAndMergeSubmodelModels(srcDir, destDir);
        expect(result).not.toBeNull();
        expect(fs.existsSync(path.join(destDir, 'tileset.json'))).toBe(true);
        expect(fs.existsSync(path.join(destDir, 'submodel_0000', 'LOD-0', 'tile.b3dm'))).toBe(true);

        // Simulate pre-rescued folder missing root tileset.json
        fs.unlinkSync(path.join(destDir, 'tileset.json'));
        const repaired = repairArchivedSplitModelTilesetIfNeeded(destDir);
        expect(repaired).not.toBeNull();
        expect(fs.existsSync(path.join(destDir, 'tileset.json'))).toBe(true);
    });
});
