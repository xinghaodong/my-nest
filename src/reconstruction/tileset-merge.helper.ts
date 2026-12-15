import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SubmodelModelSource {
    name: string;
    modelDir: string;
    tilesetPath: string;
}

export interface MergeTilesetResult {
    submodelCount: number;
    childCount: number;
    tilesetPath: string;
}

interface Aabb3D {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
}

const IDENTITY_MATRIX: number[] = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
];

function isValidMatrix16(val: unknown): val is number[] {
    return Array.isArray(val) && val.length === 16 && val.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function matricesApproxEqual(a: number[] | null, b: number[] | null, eps = 1e-7): boolean {
    if (!a && !b) return true;
    if (!a || !b || a.length !== 16 || b.length !== 16) return false;
    for (let i = 0; i < 16; i++) {
        if (Math.abs(a[i] - b[i]) > eps) return false;
    }
    return true;
}

function transformPointColMajor(x: number, y: number, z: number, m: number[]): [number, number, number] {
    return [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
}

function boxToTransformedAabb(box: unknown, matrix: number[]): Aabb3D | null {
    if (!Array.isArray(box) || box.length !== 12 || !box.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        return null;
    }
    const [cx, cy, cz, hxx, hxy, hxz, hyx, hyy, hyz, hzx, hzy, hzz] = box;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
            for (const sz of [-1, 1]) {
                const lx = cx + sx * hxx + sy * hyx + sz * hzx;
                const ly = cy + sx * hxy + sy * hyy + sz * hzy;
                const lz = cz + sx * hxz + sy * hyz + sz * hzz;
                const [wx, wy, wz] = transformPointColMajor(lx, ly, lz, matrix);
                if (wx < minX) minX = wx;
                if (wy < minY) minY = wy;
                if (wz < minZ) minZ = wz;
                if (wx > maxX) maxX = wx;
                if (wy > maxY) maxY = wy;
                if (wz > maxZ) maxZ = wz;
            }
        }
    }

    return { minX, minY, minZ, maxX, maxY, maxZ };
}

function unionAabbs(aabbs: Aabb3D[]): Aabb3D | null {
    if (aabbs.length === 0) return null;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const b of aabbs) {
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.minZ < minZ) minZ = b.minZ;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
        if (b.maxZ > maxZ) maxZ = b.maxZ;
    }

    return { minX, minY, minZ, maxX, maxY, maxZ };
}

function aabbToBox(aabb: Aabb3D): number[] {
    const cx = (aabb.minX + aabb.maxX) / 2;
    const cy = (aabb.minY + aabb.maxY) / 2;
    const cz = (aabb.minZ + aabb.maxZ) / 2;
    const hx = (aabb.maxX - aabb.minX) / 2;
    const hy = (aabb.maxY - aabb.minY) / 2;
    const hz = (aabb.maxZ - aabb.minZ) / 2;
    return [cx, cy, cz, hx, 0, 0, 0, hy, 0, 0, 0, hz];
}

function rewriteContentUri(uri: unknown, prefix: string): unknown {
    if (typeof uri !== 'string' || !uri) return uri;
    if (uri.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) {
        return uri;
    }
    const clean = uri.replace(/^\.\//, '');
    return `${prefix}/${clean}`;
}

function prefixNodeContentUris(node: any, prefix: string): any {
    if (!node || typeof node !== 'object') return node;
    const cloned: any = { ...node };

    if (cloned.content && typeof cloned.content === 'object') {
        cloned.content = {
            ...cloned.content,
            uri: rewriteContentUri(cloned.content.uri, prefix),
        };
    }

    if (Array.isArray(cloned.contents)) {
        cloned.contents = cloned.contents.map((c: any) =>
            c && typeof c === 'object' ? { ...c, uri: rewriteContentUri(c.uri, prefix) } : c,
        );
    }

    if (Array.isArray(cloned.children)) {
        cloned.children = cloned.children.map((child: any) => prefixNodeContentUris(child, prefix));
    }

    return cloned;
}

function mergeBoundingVolumes(
    subRoots: Array<{ root: any; transform: number[] | null }>,
    useWorldTransform: boolean,
): Record<string, any> | undefined {
    const aabbs: Aabb3D[] = [];
    for (const item of subRoots) {
        const bv = item.root?.boundingVolume;
        if (bv?.box) {
            const mat = useWorldTransform && item.transform ? item.transform : IDENTITY_MATRIX;
            const aabb = boxToTransformedAabb(bv.box, mat);
            if (aabb) aabbs.push(aabb);
        }
    }
    const unionBox = unionAabbs(aabbs);
    if (unionBox) {
        return { box: aabbToBox(unionBox) };
    }

    const regions = subRoots
        .map((item) => item.root?.boundingVolume?.region)
        .filter((r): r is number[] => Array.isArray(r) && r.length === 6);
    if (regions.length > 0) {
        return {
            region: [
                Math.min(...regions.map((r) => r[0])),
                Math.min(...regions.map((r) => r[1])),
                Math.max(...regions.map((r) => r[2])),
                Math.max(...regions.map((r) => r[3])),
                Math.min(...regions.map((r) => r[4])),
                Math.max(...regions.map((r) => r[5])),
            ],
        };
    }

    return subRoots[0]?.root?.boundingVolume;
}

/**
 * 扫描 OpenDroneMap submodels 目录，找出所有已产出 3d_tiles/model/tileset.json 的子块
 */
export function findSubmodelModelDirs(submodelsRoot: string): SubmodelModelSource[] {
    if (!fs.existsSync(submodelsRoot)) return [];
    const entries = fs.readdirSync(submodelsRoot, { withFileTypes: true });
    return entries
        .filter((e) => e.isDirectory() && /^submodel_\d+$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((e) => {
            const modelDir = path.join(submodelsRoot, e.name, '3d_tiles', 'model');
            const tilesetPath = path.join(modelDir, 'tileset.json');
            return { name: e.name, modelDir, tilesetPath };
        })
        .filter((item) => fs.existsSync(item.tilesetPath));
}

/**
 * 方案 A2：将多个子块的 3D Tiles 递归合并为单个根 tileset.json，
 * 所有子节点的 content.uri 自动加 submodel_xxxx/ 前缀。
 */
export function mergeSubmodelTilesets(
    targetModelDir: string,
    sources: Array<{ name: string; tilesetPath: string }>,
): MergeTilesetResult {
    if (sources.length === 0) {
        throw new Error('没有可合并的子块 tileset.json');
    }

    const parsedList = sources.map((src) => {
        const raw = JSON.parse(fs.readFileSync(src.tilesetPath, 'utf-8'));
        const root = raw?.root;
        if (!root || typeof root !== 'object') {
            throw new Error(`子块 ${src.name} 缺少有效的 root 节点: ${src.tilesetPath}`);
        }
        const transform = isValidMatrix16(root.transform) ? root.transform : null;
        return { name: src.name, raw, root, transform };
    });

    const firstTransform = parsedList[0].transform;
    const allSameTransform = parsedList.every((item) => matricesApproxEqual(item.transform, firstTransform));
    const hasAnyRootContent = parsedList.some(
        (p) => Boolean(p.root?.content?.uri) || (Array.isArray(p.root?.contents) && p.root.contents.length > 0),
    );

    const maxTopGeometricError = Math.max(
        100,
        ...parsedList.map((p) => (typeof p.raw?.geometricError === 'number' ? p.raw.geometricError : 0)),
    );
    const maxRootGeometricError = Math.max(
        100,
        ...parsedList.map((p) => (typeof p.root?.geometricError === 'number' ? p.root.geometricError : 0)),
    );

    let mergedRoot: Record<string, any>;
    let totalChildren = 0;

    if (allSameTransform && !hasAnyRootContent) {
        const mergedChildren: any[] = [];
        for (const item of parsedList) {
            const subChildren = Array.isArray(item.root.children) ? item.root.children : [];
            for (const child of subChildren) {
                mergedChildren.push(prefixNodeContentUris(child, item.name));
            }
        }
        totalChildren = mergedChildren.length;
        const boundingVolume = mergeBoundingVolumes(parsedList, false);
        mergedRoot = {
            ...(firstTransform ? { transform: firstTransform } : {}),
            ...(boundingVolume ? { boundingVolume } : {}),
            geometricError: maxRootGeometricError,
            refine: 'ADD',
            children: mergedChildren,
        };
    } else {
        const wrappedSubRoots = parsedList.map((item) => ({
            ...prefixNodeContentUris(item.root, item.name),
            refine: item.root.refine || 'ADD',
        }));
        totalChildren = wrappedSubRoots.length;
        const boundingVolume = mergeBoundingVolumes(parsedList, true);
        mergedRoot = {
            ...(boundingVolume ? { boundingVolume } : {}),
            geometricError: maxRootGeometricError,
            refine: 'ADD',
            children: wrappedSubRoots,
        };
    }

    const mergedTileset = {
        asset: parsedList[0].raw?.asset || { version: '1.0' },
        geometricError: maxTopGeometricError,
        root: mergedRoot,
    };

    fs.mkdirSync(targetModelDir, { recursive: true });
    const outPath = path.join(targetModelDir, 'tileset.json');
    fs.writeFileSync(outPath, JSON.stringify(mergedTileset, null, 2), 'utf-8');

    return {
        submodelCount: parsedList.length,
        childCount: totalChildren,
        tilesetPath: outPath,
    };
}

/**
 * 归档时处理 split-merge 任务：若根目录无 3d_tiles/model/tileset.json，
 * 但 submodels/submodel_xxxx/3d_tiles/model 存在，则拷贝子块瓦片目录并生成合成根 tileset.json。
 */
export async function archiveAndMergeSubmodelModels(
    srcDir: string,
    destModelDir: string,
): Promise<MergeTilesetResult | null> {
    const rootModelTileset = path.join(srcDir, '3d_tiles', 'model', 'tileset.json');
    if (fs.existsSync(rootModelTileset)) {
        return null;
    }

    const submodelsRoot = path.join(srcDir, 'submodels');
    const sources = findSubmodelModelDirs(submodelsRoot);
    if (sources.length === 0) {
        return null;
    }

    await fs.promises.mkdir(destModelDir, { recursive: true });
    for (const src of sources) {
        const targetSubDir = path.join(destModelDir, src.name);
        await fs.promises.cp(src.modelDir, targetSubDir, { recursive: true, force: true });
    }

    return mergeSubmodelTilesets(destModelDir, sources);
}

/**
 * 对已抢救拷入 uploads/models/<uuid>/3d_tiles/model/submodel_xxxx 的存量分块目录补生成根 tileset.json
 */
export function repairArchivedSplitModelTilesetIfNeeded(archivedModelDir: string): MergeTilesetResult | null {
    const rootTileset = path.join(archivedModelDir, 'tileset.json');
    if (fs.existsSync(rootTileset) || !fs.existsSync(archivedModelDir)) {
        return null;
    }

    const entries = fs.readdirSync(archivedModelDir, { withFileTypes: true });
    const sources = entries
        .filter((e) => e.isDirectory() && /^submodel_\d+$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((e) => ({
            name: e.name,
            tilesetPath: path.join(archivedModelDir, e.name, 'tileset.json'),
        }))
        .filter((item) => fs.existsSync(item.tilesetPath));

    if (sources.length === 0) {
        return null;
    }

    return mergeSubmodelTilesets(archivedModelDir, sources);
}
