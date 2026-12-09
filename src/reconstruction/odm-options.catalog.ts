import { BadRequestException } from '@nestjs/common';

export type OdmOptionValueType = 'bool' | 'int' | 'float' | 'enum' | 'string';

export interface RawNodeOdmOption {
    name: string;
    type: OdmOptionValueType;
    value: string | boolean | number;
    domain: string | string[];
    help: string;
}

export interface OdmOptionGroupMeta {
    key: string;
    label: string;
    order: number;
}

export interface OdmOptionCnMeta {
    label: string;
    description: string;
    group: string;
    dangerWarning?: string;
}

export interface OdmOptionSchemaItem {
    name: string;
    type: OdmOptionValueType;
    defaultValue: boolean | number | string;
    domain: string | string[];
    min?: number;
    max?: number;
    step?: number;
    choices?: string[];
    label: string;
    description: string;
    help: string;
    group: string;
    groupLabel: string;
    dangerWarning?: string;
}

/**
 * 安全与稳定性隔离名单：
 * - 文件路径 / 外部集群地址型参数不适用于浏览器 ZIP 上传接口；
 * - max-concurrency 由宿主机容器策略管控，避免单任务拉垮服务。
 */
export const BLOCKED_ODM_OPTION_NAMES = new Set<string>([
    'project-path',
    'copy-to',
    'sm-cluster',
    'rerun-from',
    'rerun',
    'rerun-all',
    'align',
    'gcp',
    'geo',
    'cameras',
    'max-concurrency',
]);

export const ODM_OPTION_GROUPS: OdmOptionGroupMeta[] = [
    { key: 'mesh_texture', label: '三维网格与贴图', order: 1 },
    { key: 'pointcloud', label: '稠密点云与滤波', order: 2 },
    { key: 'ortho_dem', label: '二维正射与高程 DEM', order: 3 },
    { key: 'sfm_camera', label: '特征匹配与相机姿态', order: 4 },
    { key: 'boundary_mask', label: '裁剪边界与 AI 抠图', order: 5 },
    { key: 'perf_misc', label: '流程、分块与视频', order: 6 },
];

const GROUP_LABEL_MAP = new Map(ODM_OPTION_GROUPS.map((g) => [g.key, g.label]));

export const ODM_OPTION_CN_META: Record<string, OdmOptionCnMeta> = {
    // 1. 三维网格与贴图
    '3d-tiles': {
        label: '生成 Cesium 3D Tiles',
        description: '将实景网格与点云切片为 OGC 3D Tiles 格式，供 Cesium 流式加载查看。',
        group: 'mesh_texture',
    },
    gltf: {
        label: '导出 GLB 单体模型',
        description: '额外导出带纹理的单文件二进制 glTF (.glb)，便于独立展示或导入 Blender/Three.js。',
        group: 'mesh_texture',
    },
    'mesh-octree-depth': {
        label: '网格八叉树细分层级',
        description: '控制三维网格雕刻格子细分深度（1~14）。8 适合极速预览，10~12 建筑棱角更锐利，数值越高越吃内存。',
        group: 'mesh_texture',
        dangerWarning: '超过 12 级内存与耗时呈指数暴涨，低内存机器慎选',
    },
    'mesh-size': {
        label: '网格最大顶点数',
        description: '限制最终输出三维网格的最大顶点数量（如 200000），配合八叉树深度共同决定细节上限。',
        group: 'mesh_texture',
    },
    'skip-3dmodel': {
        label: '跳过 3D 模型生成',
        description: '只做正射影像/DEM 时开启可大幅节省时间。',
        group: 'mesh_texture',
    },
    'use-3dmesh': {
        label: '使用完整 3D 网格生成正射',
        description: '默认用 2.5D 网格投影正射；开启后使用完整 3D 网格计算正射（平坦区域差异不大）。',
        group: 'mesh_texture',
    },
    'texturing-skip-global-seam-leveling': {
        label: '跳过纹理全局匀色',
        description: '跳过不同照片间的明暗匀色处理。仅建议多光谱/热红外辐射定标数据开启。',
        group: 'mesh_texture',
    },
    'texturing-keep-unseen-faces': {
        label: '保留未拍摄到的背面三角面',
        description: '保留相机视角未拍到的网格面（可能出现纯色补面）。',
        group: 'mesh_texture',
    },
    'texturing-single-material': {
        label: '合并为单一材质与贴图',
        description: '让导出的模型只使用单个材质与单张纹理大图，方便部分外部三维软件导入。',
        group: 'mesh_texture',
    },

    // 2. 稠密点云与滤波
    'pc-quality': {
        label: '稠密点云精细度',
        description: '决定稠密点云密度与后续网格细节（lowest 最快防 OOM，medium 为官方默认；每升一档耗时内存约翻 4 倍）。',
        group: 'pointcloud',
        dangerWarning: 'high / ultra 档位耗时和内存极高，CPU 环境容易 OOM',
    },
    'pc-filter': {
        label: '点云去噪标准差阈值',
        description: '真正的点云去噪参数：删除偏离局部均值超过 N 倍标准差的飞点/噪点，设为 0 关闭滤波。',
        group: 'pointcloud',
    },
    'pc-sample': {
        label: '点云半径抽稀 (米)',
        description: '在半径 N 米球体内仅保留一个点，用于统一密度与缩小点云体积，设为 0 不抽稀。',
        group: 'pointcloud',
    },
    'pc-classify': {
        label: '点云地面分类',
        description: '使用形态学滤波器自动区分地面点与非地面点（建筑物/树木），生成 DTM 需依赖分类结果。',
        group: 'pointcloud',
    },
    'pc-rectify': {
        label: '点云地面纠偏补洞',
        description: '重分类误判地面点并填补空洞，可提升 DTM 裸地地形平滑度。',
        group: 'pointcloud',
    },
    'pc-skip-geometric': {
        label: '跳过深度图几何一致性校验',
        description: '跳过后算得更快且更省内存，但点云漂浮噪点会明显增多。',
        group: 'pointcloud',
    },
    'pc-ept': {
        label: '导出 EPT 切片点云',
        description: '输出 Entwine Point Tile (EPT) 格式层级点云目录。',
        group: 'pointcloud',
    },
    'pc-copc': {
        label: '导出 COPC 云优化点云',
        description: '输出支持 HTTP Range 按需加载的 Cloud Optimized Point Cloud 文件。',
        group: 'pointcloud',
    },
    'pc-las': {
        label: '导出 LAS 非压缩点云',
        description: '除默认压缩 .laz 外，额外导出标准未压缩 .las 点云文件。',
        group: 'pointcloud',
    },
    'pc-csv': {
        label: '导出 CSV 坐标点云',
        description: '将点云坐标导出为纯文本 CSV 表格，大点云体积很大。',
        group: 'pointcloud',
    },
    'smrf-scalar': {
        label: 'SMRF 地面滤波尺度系数',
        description: '简单形态学地面滤波（pc-classify / dtm）的高程放大系数，一般保持默认即可。',
        group: 'pointcloud',
    },
    'smrf-slope': {
        label: 'SMRF 坡度阈值',
        description: '地面滤波允许的最大地形坡度（高差/水平距），山地陡坡场景可适当调大。',
        group: 'pointcloud',
    },
    'smrf-threshold': {
        label: 'SMRF 高程阈值 (米)',
        description: '判定地面点与地物点的高差门槛（米）。',
        group: 'pointcloud',
    },
    'smrf-window': {
        label: 'SMRF 滤波窗口半径 (米)',
        description: '滤除大面积建筑屋顶所需的窗口半径，厂房越大窗口通常需设得越大。',
        group: 'pointcloud',
    },

    // 3. 二维正射与高程 DEM
    'skip-orthophoto': {
        label: '跳过二维正射影像 (DOM)',
        description: '关闭（false）即可生成垂直俯视消除透视畸变的高清正射拼接大图 odm_orthophoto.tif。',
        group: 'ortho_dem',
    },
    'fast-orthophoto': {
        label: '极速正射模式',
        description: '跳过稠密点云与三维模型，直接用稀疏点云快速拼二维正射大图（开启后会无精细三维成果）。',
        group: 'ortho_dem',
    },
    'orthophoto-resolution': {
        label: '正射影像分辨率 (cm/px)',
        description: '每像素代表的地面厘米数，越小越清晰（受限于原始航拍地面分辨率 GSD）。',
        group: 'ortho_dem',
    },
    'orthophoto-png': {
        label: '额外导出 PNG 正射预览图',
        description: '除 GeoTIFF 外额外生成通用 PNG 大图，方便浏览器直接预览与下载。',
        group: 'ortho_dem',
    },
    'orthophoto-kmz': {
        label: '导出 Google Earth (KMZ)',
        description: '打包导出可直接拖入 Google Earth 打开的正射影像压缩包。',
        group: 'ortho_dem',
    },
    'orthophoto-compression': {
        label: 'GeoTIFF 正射压缩格式',
        description: '正射影像内部压缩算法（推荐 DEFLATE 或 LZW）。',
        group: 'ortho_dem',
    },
    'orthophoto-no-tiled': {
        label: '导出条带式 GeoTIFF',
        description: '关闭分块存储改为条带式（仅旧版 GIS 软件兼容时使用）。',
        group: 'ortho_dem',
    },
    'orthophoto-cutline': {
        label: '生成正射裁切线多边形',
        description: '围绕有效区域边界生成矢量裁切线，便于多幅正射无痕拼接。',
        group: 'ortho_dem',
    },
    tiles: {
        label: '生成二维瓦片 (XYZ/TMS)',
        description: '将正射影像与 DEM 切成 Leaflet/Cesium 可直接贴地加载的静态金字塔瓦片。',
        group: 'ortho_dem',
    },
    cog: {
        label: '云优化 GeoTIFF (COG)',
        description: '生成支持局部 Range 流式读取的云优化 GeoTIFF，推荐开启。',
        group: 'ortho_dem',
    },
    'build-overviews': {
        label: '生成正射金字塔概览图',
        description: '在 GeoTIFF 内部生成多级缩略概览图，QGIS 等桌面软件秒开不卡顿。',
        group: 'ortho_dem',
    },
    dsm: {
        label: '生成数字表面模型 (DSM)',
        description: '生成包含建筑物屋顶、树木冠层高度的地表高程栅格图 dsm.tif。',
        group: 'ortho_dem',
    },
    dtm: {
        label: '生成数字地形模型 (DTM)',
        description: '自动滤除建筑和植被，只保留纯粹地面裸地高程的栅格图 dtm.tif。',
        group: 'ortho_dem',
    },
    'dem-resolution': {
        label: 'DEM 栅格分辨率 (cm/px)',
        description: 'DSM/DTM 每个像素代表的地面厘米数，受实际 GSD 限制。',
        group: 'ortho_dem',
    },
    'dem-decimation': {
        label: 'DEM 点云抽稀比例',
        description: '1 为全量不抽稀，100 约丢弃 99% 点位，仅超大测区加速时使用。',
        group: 'ortho_dem',
    },
    'dem-gapfill-steps': {
        label: 'DEM 空洞插值修补步数',
        description: '用反距离加权逐步填补点云缺失区域，0 为不填洞。',
        group: 'ortho_dem',
    },
    'dem-euclidean-map': {
        label: '生成 DEM 欧氏距离缺测图',
        description: '额外输出每个像元距离最近原始数据点的距离图，用于排查哪些地方是插值补出来的。',
        group: 'ortho_dem',
    },

    // 4. 特征匹配与相机姿态
    'feature-quality': {
        label: '特征提取清晰度',
        description: '控制拼图前每张照片缩放后的特征抽取精度。越高越不易拼接失败或重影，但也越慢。',
        group: 'sfm_camera',
    },
    'feature-type': {
        label: '特征点算法',
        description: '角点描述子算法（dspsift 综合最稳；orb 最快但鲁棒性弱于 sift 系列）。',
        group: 'sfm_camera',
    },
    'min-num-features': {
        label: '单图最少特征点数',
        description: '纹理较少（如农田/水面）重合度低时调大可提高成图率，同时耗时增加。',
        group: 'sfm_camera',
    },
    'matcher-type': {
        label: '图像匹配算法',
        description: 'flann 最稳健常用，bow 更快但大场景偶有漏匹配，bruteforce 暴力全配极慢。',
        group: 'sfm_camera',
    },
    'matcher-neighbors': {
        label: '按 GPS 邻近张数匹配',
        description: '仅与 GPS 距离最近的 N 张照片做特征匹配（0 表示由三角测量自动决定），大航测可显著提速。',
        group: 'sfm_camera',
    },
    'matcher-order': {
        label: '按文件名顺序邻近匹配',
        description: '无 GPS 序列帧（如视频抽帧）时，只匹配前后 N 张图像，0 为关闭。',
        group: 'sfm_camera',
    },
    'sfm-algorithm': {
        label: '空三重建策略 (SfM)',
        description: 'incremental 通用斜拍/环拍；triangulation 适合有精确 POS 的航测；planar 适合定高垂直正射提速。',
        group: 'sfm_camera',
    },
    'sfm-no-partial': {
        label: '禁止合并局部子模型',
        description: '重叠度不足产生多块孤立重建时，不尝试强行拼接合并。',
        group: 'sfm_camera',
    },
    'camera-lens': {
        label: '镜头畸变模型',
        description: '通常保持 auto 自动识别；鱼眼/全景相机可手动指定投影模型改善去畸变。',
        group: 'sfm_camera',
    },
    'use-exif': {
        label: '使用 EXIF GPS 地理配准',
        description: '读取航拍照片自带经纬高进行真实世界坐标对齐。',
        group: 'sfm_camera',
    },
    'force-gps': {
        label: '强制叠加 GPS 约束',
        description: '即使存在地面控制点 (GCP)，仍将照片 EXIF GPS 纳入重建平差。',
        group: 'sfm_camera',
    },
    'gps-accuracy': {
        label: 'GPS 定位误差估计 (米)',
        description: '默认 3 米。RTK 厘米级照片可减小它；大测区若出现“中间鼓包/碗状变形”，适当调小有助压平。',
        group: 'sfm_camera',
    },
    'gps-z-offset': {
        label: 'GPS 垂直高程补偿 (米)',
        description: '给所有照片 EXIF 高程统一加上固定偏移（如椭球高换算正高）。',
        group: 'sfm_camera',
    },
    'use-fixed-camera-params': {
        label: '锁定相机内参不做优化',
        description: '平差时不改写畸变与焦距，有助于抑制大区域“穹顶/碗状变形”或卷帘快门畸变。',
        group: 'sfm_camera',
    },
    'use-hybrid-bundle-adjustment': {
        label: '启用混合光束法平差',
        description: '每 100 张做一次全局平差，上千张大图集时可明显加速。',
        group: 'sfm_camera',
    },
    'rolling-shutter': {
        label: '启用卷帘快门畸变校正',
        description: '针对电子卷帘快门相机高速飞行连拍导致的图像斜拉“果冻效应”进行补偿。',
        group: 'sfm_camera',
    },
    'rolling-shutter-readout': {
        label: '传感器读出时间 (毫秒)',
        description: '手动覆盖相机传感器卷帘快门读出耗时（0 表示查内置相机库）。',
        group: 'sfm_camera',
    },
    'radiometric-calibration': {
        label: '辐射定标 (多光谱/热红外)',
        description: '普通 RGB 航拍保持 none；处理多光谱/热红外反射率数据时使用。',
        group: 'sfm_camera',
    },
    'primary-band': {
        label: '多光谱主对齐波段',
        description: '多光谱数据集中用于几何对齐的清晰主波段名称（普通相机保持 auto）。',
        group: 'sfm_camera',
    },
    'skip-band-alignment': {
        label: '跳过多光谱波段对齐',
        description: '若多光谱各波段图像已事先对齐配准，开启可跳过重复对齐。',
        group: 'sfm_camera',
    },

    // 5. 裁剪边界与 AI 抠图
    'auto-boundary': {
        label: '自动边界裁剪',
        description: '按相机拍摄范围自动限定重建边界，过滤远处背景和天空飞点，模型边缘更整洁。',
        group: 'boundary_mask',
    },
    'auto-boundary-distance': {
        label: '自动边界外扩距离 (米)',
        description: '配合 auto-boundary 使用，设置相机位置到外边界的距离（0 为自动计算）。',
        group: 'boundary_mask',
    },
    crop: {
        label: '成果内缩裁剪缓冲区 (米)',
        description: '沿边界向内收 N 米裁剪，去除边缘模糊拉伸三角面，0 为不裁剪。',
        group: 'boundary_mask',
    },
    boundary: {
        label: '自定义 GeoJSON 裁剪边界',
        description: '填入 GeoJSON 多边形字符串，精确限定只在该范围内出图与建模。',
        group: 'boundary_mask',
    },
    'sky-removal': {
        label: 'AI 自动剔除天空',
        description: '实验性：用 AI 识别并遮罩天空区域，防止大角度斜拍时天空蓝灰颜色贴到楼顶边缘。',
        group: 'boundary_mask',
    },
    'bg-removal': {
        label: 'AI 自动剔除背景',
        description: '实验性：用 AI 自动遮罩远景背景，适合环绕拍摄单体目标物。',
        group: 'boundary_mask',
    },

    // 6. 流程、分块与视频
    'end-with': {
        label: '流水线截止阶段',
        description: '只跑到指定阶段即停止（默认 odm_postprocess 完整跑完）。',
        group: 'perf_misc',
    },
    'skip-report': {
        label: '跳过质检报告 PDF',
        description: '开启后不生成 odm_report/report.pdf。',
        group: 'perf_misc',
    },
    'optimize-disk-space': {
        label: '极限省盘模式',
        description: '边算边删重型中间文件以节省磁盘空间，开启后无法从中间阶段重跑。',
        group: 'perf_misc',
    },
    'no-gpu': {
        label: '强制禁用 GPU 加速',
        description: '即使宿主机存在 CUDA GPU，也强制仅使用 CPU 运算。',
        group: 'perf_misc',
    },
    'ignore-gsd': {
        label: '忽略 GSD 强行全像素算',
        description: '禁止自动降采样直接用原图全分辨率硬算，极大概率耗尽内存崩溃，非特殊情况切勿开启！',
        group: 'perf_misc',
        dangerWarning: '高危：极易引发 OOM 内存溢出并使耗时倍增，官方强烈不建议打开',
    },
    split: {
        label: '子模型分片阈值 (张数)',
        description: '超过此照片数量时拆分为多个子模型分别重建再拼接（默认 999999 不分片）。',
        group: 'perf_misc',
    },
    'split-overlap': {
        label: '分片重叠半径 (米)',
        description: '分片建模时相邻子模型共享重叠边缘照片的半径（米）。',
        group: 'perf_misc',
    },
    'sm-no-align': {
        label: '分片合并跳过二次对齐',
        description: 'GPS 极准的超大规模数据集分片后可跳过二次对齐以提速。',
        group: 'perf_misc',
    },
    merge: {
        label: '分片合并内容范围',
        description: '分片重建后需要拼接合并的成果类型（all 为全部）。',
        group: 'perf_misc',
    },
    'merge-skip-blending': {
        label: '合并正射跳过羽化融合',
        description: '分片正射拼接时跳过耗时羽化融合（可能出现接缝线）。',
        group: 'perf_misc',
    },
    'video-limit': {
        label: '视频最大抽帧数',
        description: '当输入包含航拍视频时，最多提取多少帧参与三维重建（0 不限制）。',
        group: 'perf_misc',
    },
    'video-resolution': {
        label: '视频抽帧最大分辨率 (px)',
        description: '从航拍视频抽帧时的最大像素边长限制。',
        group: 'perf_misc',
    },
};

/**
 * 兜底元数据（当 NodeODM 容器暂时不可达时使用，结构与实时 GET /options 完全一致）
 */
export const FALLBACK_RAW_NODEODM_OPTIONS: RawNodeOdmOption[] = [
    { name: 'end-with', type: 'enum', value: 'odm_postprocess', domain: ['dataset', 'split', 'merge', 'opensfm', 'openmvs', 'odm_filterpoints', 'odm_meshing', 'mvs_texturing', 'odm_georeferencing', 'odm_dem', 'odm_orthophoto', 'odm_report', 'odm_postprocess'], help: 'End processing at this stage.' },
    { name: 'min-num-features', type: 'int', value: '10000', domain: 'integer', help: 'Minimum number of features to extract per image.' },
    { name: 'feature-type', type: 'enum', value: 'dspsift', domain: ['akaze', 'dspsift', 'hahog', 'orb', 'sift'], help: 'Feature extraction algorithm.' },
    { name: 'feature-quality', type: 'enum', value: 'high', domain: ['ultra', 'high', 'medium', 'low', 'lowest'], help: 'Set feature extraction quality.' },
    { name: 'matcher-type', type: 'enum', value: 'flann', domain: ['bow', 'bruteforce', 'flann'], help: 'Matcher algorithm.' },
    { name: 'matcher-neighbors', type: 'int', value: '0', domain: 'positive integer', help: 'Perform image matching with nearest GPS neighbors.' },
    { name: 'matcher-order', type: 'int', value: '0', domain: 'positive integer', help: 'Perform image matching by filename order.' },
    { name: 'use-fixed-camera-params', type: 'bool', value: 'false', domain: '', help: 'Turn off camera parameter optimization.' },
    { name: 'camera-lens', type: 'enum', value: 'auto', domain: ['auto', 'perspective', 'brown', 'fisheye', 'fisheye_opencv', 'spherical', 'equirectangular', 'dual'], help: 'Camera projection type.' },
    { name: 'radiometric-calibration', type: 'enum', value: 'none', domain: ['none', 'camera', 'camera+sun'], help: 'Radiometric calibration mode.' },
    { name: 'use-hybrid-bundle-adjustment', type: 'bool', value: 'false', domain: '', help: 'Run hybrid bundle adjustment.' },
    { name: 'sfm-algorithm', type: 'enum', value: 'incremental', domain: ['incremental', 'triangulation', 'planar'], help: 'Structure from motion algorithm.' },
    { name: 'sfm-no-partial', type: 'bool', value: 'false', domain: '', help: 'Do not merge partial reconstructions.' },
    { name: 'sky-removal', type: 'bool', value: 'false', domain: '', help: 'AI remove sky mask.' },
    { name: 'bg-removal', type: 'bool', value: 'false', domain: '', help: 'AI remove background mask.' },
    { name: 'use-3dmesh', type: 'bool', value: 'false', domain: '', help: 'Use full 3D mesh for orthophoto.' },
    { name: 'skip-3dmodel', type: 'bool', value: 'false', domain: '', help: 'Skip 3D model generation.' },
    { name: 'skip-report', type: 'bool', value: 'false', domain: '', help: 'Skip PDF report generation.' },
    { name: 'skip-orthophoto', type: 'bool', value: 'false', domain: '', help: 'Skip orthophoto generation.' },
    { name: 'ignore-gsd', type: 'bool', value: 'false', domain: '', help: 'Ignore GSD estimate.' },
    { name: 'no-gpu', type: 'bool', value: 'false', domain: '', help: 'Disable GPU acceleration.' },
    { name: 'mesh-size', type: 'int', value: '200000', domain: 'positive integer', help: 'Max vertex count of output mesh.' },
    { name: 'mesh-octree-depth', type: 'int', value: '11', domain: 'integer: 1 <= x <= 14', help: 'Octree depth for mesh reconstruction.' },
    { name: 'fast-orthophoto', type: 'bool', value: 'false', domain: '', help: 'Generate orthophoto directly from sparse reconstruction.' },
    { name: 'crop', type: 'float', value: '3', domain: 'positive float', help: 'Crop buffer around boundaries in meters.' },
    { name: 'boundary', type: 'string', value: '', domain: 'json', help: 'GeoJSON polygon limiting area.' },
    { name: 'auto-boundary', type: 'bool', value: 'false', domain: '', help: 'Automatically set boundary using camera shots.' },
    { name: 'auto-boundary-distance', type: 'float', value: '0', domain: 'positive float', help: 'Distance between shots and boundary edge.' },
    { name: 'pc-quality', type: 'enum', value: 'medium', domain: ['ultra', 'high', 'medium', 'low', 'lowest'], help: 'Set point cloud quality.' },
    { name: 'pc-classify', type: 'bool', value: 'false', domain: '', help: 'Classify point cloud outputs.' },
    { name: 'pc-csv', type: 'bool', value: 'false', domain: '', help: 'Export point cloud in CSV.' },
    { name: 'pc-las', type: 'bool', value: 'false', domain: '', help: 'Export point cloud in LAS.' },
    { name: 'pc-ept', type: 'bool', value: 'false', domain: '', help: 'Export point cloud in EPT.' },
    { name: 'pc-copc', type: 'bool', value: 'false', domain: '', help: 'Save point cloud in COPC.' },
    { name: 'pc-filter', type: 'float', value: '5', domain: 'positive float', help: 'Filter outlier points by standard deviation.' },
    { name: 'pc-sample', type: 'float', value: '0', domain: 'positive float', help: 'Sample point cloud within radius in meters.' },
    { name: 'pc-skip-geometric', type: 'bool', value: 'false', domain: '', help: 'Skip geometric depthmap consistency.' },
    { name: 'smrf-scalar', type: 'float', value: '1.25', domain: 'positive float', help: 'SMRF elevation scalar.' },
    { name: 'smrf-slope', type: 'float', value: '0.15', domain: 'positive float', help: 'SMRF slope parameter.' },
    { name: 'smrf-threshold', type: 'float', value: '0.5', domain: 'positive float', help: 'SMRF elevation threshold.' },
    { name: 'smrf-window', type: 'float', value: '18', domain: 'positive float', help: 'SMRF window radius.' },
    { name: 'texturing-skip-global-seam-leveling', type: 'bool', value: 'false', help: 'Skip seam leveling.', domain: '' },
    { name: 'texturing-keep-unseen-faces', type: 'bool', value: 'false', domain: '', help: 'Keep unseen faces.' },
    { name: 'texturing-single-material', type: 'bool', value: 'false', domain: '', help: 'Single material/texture.' },
    { name: 'gltf', type: 'bool', value: 'false', domain: '', help: 'Generate GLB textured model.' },
    { name: 'use-exif', type: 'bool', value: 'false', domain: '', help: 'Use EXIF for georeferencing.' },
    { name: 'dtm', type: 'bool', value: 'false', domain: '', help: 'Build DTM.' },
    { name: 'dsm', type: 'bool', value: 'false', domain: '', help: 'Build DSM.' },
    { name: 'dem-gapfill-steps', type: 'int', value: '3', domain: 'positive integer', help: 'Number of gapfill steps.' },
    { name: 'dem-resolution', type: 'float', value: '5', domain: 'float', help: 'DEM resolution in cm/px.' },
    { name: 'dem-decimation', type: 'int', value: '1', domain: 'positive integer', help: 'Decimate points before DEM.' },
    { name: 'dem-euclidean-map', type: 'bool', value: 'false', domain: '', help: 'Compute euclidean map for DEM.' },
    { name: 'orthophoto-resolution', type: 'float', value: '5', domain: 'float > 0.0', help: 'Orthophoto resolution in cm/px.' },
    { name: 'orthophoto-no-tiled', type: 'bool', value: 'false', domain: '', help: 'Striped GeoTIFF.' },
    { name: 'orthophoto-png', type: 'bool', value: 'false', domain: '', help: 'Generate PNG orthophoto.' },
    { name: 'orthophoto-kmz', type: 'bool', value: 'false', domain: '', help: 'Generate KMZ orthophoto.' },
    { name: 'orthophoto-compression', type: 'enum', value: 'DEFLATE', domain: ['JPEG', 'LZW', 'PACKBITS', 'DEFLATE', 'LZMA', 'NONE'], help: 'Orthophoto compression.' },
    { name: 'orthophoto-cutline', type: 'bool', value: 'false', domain: '', help: 'Generate orthophoto cutline.' },
    { name: 'tiles', type: 'bool', value: 'false', domain: '', help: 'Generate static tiles for orthophotos and DEMs.' },
    { name: '3d-tiles', type: 'bool', value: 'false', domain: '', help: 'Generate OGC 3D Tiles.' },
    { name: 'rolling-shutter', type: 'bool', value: 'false', domain: '', help: 'Enable rolling shutter correction.' },
    { name: 'rolling-shutter-readout', type: 'float', value: '0', domain: 'positive integer', help: 'Rolling shutter readout time in ms.' },
    { name: 'build-overviews', type: 'bool', value: 'false', domain: '', help: 'Build orthophoto overviews.' },
    { name: 'cog', type: 'bool', value: 'false', domain: '', help: 'Create Cloud-Optimized GeoTIFFs.' },
    { name: 'video-limit', type: 'int', value: '500', domain: 'positive integer', help: 'Max video frames.' },
    { name: 'video-resolution', type: 'int', value: '4000', domain: 'positive integer', help: 'Max video frame resolution.' },
    { name: 'split', type: 'int', value: '999999', domain: 'positive integer', help: 'Average images per submodel.' },
    { name: 'split-overlap', type: 'float', value: '150', domain: 'positive integer', help: 'Overlap radius between submodels.' },
    { name: 'sm-no-align', type: 'bool', value: 'false', domain: '', help: 'Skip submodel alignment.' },
    { name: 'merge', type: 'enum', value: 'all', domain: ['all', 'pointcloud', 'orthophoto', 'dem'], help: 'Merge scope.' },
    { name: 'merge-skip-blending', type: 'bool', value: 'false', domain: '', help: 'Skip orthophoto blending.' },
    { name: 'force-gps', type: 'bool', value: 'false', domain: '', help: 'Force EXIF GPS usage.' },
    { name: 'gps-accuracy', type: 'float', value: '3', domain: 'positive float', help: 'GPS accuracy DOP in meters.' },
    { name: 'gps-z-offset', type: 'float', value: '0', domain: 'float', help: 'GPS vertical Z offset in meters.' },
    { name: 'optimize-disk-space', type: 'bool', value: 'false', domain: '', help: 'Delete heavy intermediate files.' },
    { name: 'pc-rectify', type: 'bool', value: 'false', domain: '', help: 'Perform ground rectification.' },
    { name: 'primary-band', type: 'string', value: 'auto', domain: 'string', help: 'Primary band name.' },
    { name: 'skip-band-alignment', type: 'bool', value: 'false', domain: '', help: 'Skip multispectral band alignment.' },
];

export function coerceOdmDefaultValue(type: OdmOptionValueType, rawValue: unknown): boolean | number | string {
    if (type === 'bool') {
        return rawValue === true || rawValue === 'true';
    }
    if (type === 'int' || type === 'float') {
        const num = Number(rawValue);
        return Number.isFinite(num) ? num : 0;
    }
    if (rawValue === null || rawValue === undefined || rawValue === 'None') {
        return '';
    }
    return String(rawValue);
}

export function parseOdmDomainBounds(
    type: OdmOptionValueType,
    domain: string | string[],
): { min?: number; max?: number; step?: number; choices?: string[] } {
    if (Array.isArray(domain)) {
        return { choices: domain.map(String) };
    }
    if (type !== 'int' && type !== 'float') {
        return {};
    }

    const domainText = String(domain || '').toLowerCase();
    const step = type === 'int' ? 1 : 0.1;

    // 匹配类似 "integer: 1 <= x <= 14"
    const rangeMatch = domainText.match(/(-?\d+(?:\.\d+)?)\s*<=\s*x\s*<=\s*(-?\d+(?:\.\d+)?)/);
    if (rangeMatch) {
        return {
            min: Number(rangeMatch[1]),
            max: Number(rangeMatch[2]),
            step,
        };
    }

    // 匹配类似 "float > 0.0"
    const gtMatch = domainText.match(/>\s*(-?\d+(?:\.\d+)?)/);
    if (gtMatch) {
        const base = Number(gtMatch[1]);
        return {
            min: type === 'int' ? Math.floor(base) + 1 : Math.max(0.01, base + 0.01),
            step,
        };
    }

    if (domainText.includes('positive')) {
        return { min: 0, step };
    }

    return { step };
}

export function enrichNodeOdmOptions(rawOptions: RawNodeOdmOption[]): OdmOptionSchemaItem[] {
    const items: OdmOptionSchemaItem[] = [];
    for (const raw of rawOptions) {
        if (!raw || !raw.name || BLOCKED_ODM_OPTION_NAMES.has(raw.name)) {
            continue;
        }
        const meta = ODM_OPTION_CN_META[raw.name];
        const group = meta?.group || 'perf_misc';
        const bounds = parseOdmDomainBounds(raw.type, raw.domain);
        items.push({
            name: raw.name,
            type: raw.type,
            defaultValue: coerceOdmDefaultValue(raw.type, raw.value),
            domain: raw.domain,
            ...bounds,
            label: meta?.label || raw.name,
            description: meta?.description || raw.help || '',
            help: raw.help || '',
            group,
            groupLabel: GROUP_LABEL_MAP.get(group) || '其他参数',
            ...(meta?.dangerWarning ? { dangerWarning: meta.dangerWarning } : {}),
        });
    }
    return items;
}

/**
 * 严格白名单 + 类型/区间校验前端传入的动态 ODM 参数对象
 */
export function validateAndNormalizeOdmOptions(
    rawInput: unknown,
    schemaItems: OdmOptionSchemaItem[],
): Record<string, boolean | number | string> {
    if (rawInput === undefined || rawInput === null || rawInput === '') {
        return {};
    }

    let parsed: unknown = rawInput;
    if (typeof rawInput === 'string') {
        try {
            parsed = JSON.parse(rawInput);
        } catch {
            throw new BadRequestException('odmOptions 必须是合法的 JSON 对象格式');
        }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BadRequestException('odmOptions 必须是键值对对象');
    }

    const schemaMap = new Map(schemaItems.map((item) => [item.name, item]));
    const normalized: Record<string, boolean | number | string> = {};

    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (BLOCKED_ODM_OPTION_NAMES.has(key)) {
            throw new BadRequestException(`参数 "${key}" 属于服务端托管/安全受限项，不允许外部传入`);
        }
        const spec = schemaMap.get(key);
        if (!spec) {
            throw new BadRequestException(`不支持的 NodeODM 参数: "${key}"`);
        }
        if (val === undefined || val === null) {
            continue;
        }

        if (spec.type === 'bool') {
            if (typeof val === 'boolean') {
                normalized[key] = val;
            } else if (val === 'true' || val === '1') {
                normalized[key] = true;
            } else if (val === 'false' || val === '0') {
                normalized[key] = false;
            } else {
                throw new BadRequestException(`参数 "${key}" 必须为布尔值`);
            }
        } else if (spec.type === 'int' || spec.type === 'float') {
            if (val === '') continue;
            const num = typeof val === 'number' ? val : Number(val);
            if (!Number.isFinite(num)) {
                throw new BadRequestException(`参数 "${key}" 必须为有效数字`);
            }
            if (spec.type === 'int' && !Number.isInteger(num)) {
                throw new BadRequestException(`参数 "${key}" 必须为整数`);
            }
            if (spec.min !== undefined && num < spec.min) {
                throw new BadRequestException(`参数 "${key}" 不能小于 ${spec.min}`);
            }
            if (spec.max !== undefined && num > spec.max) {
                throw new BadRequestException(`参数 "${key}" 不能大于 ${spec.max}`);
            }
            normalized[key] = num;
        } else if (spec.type === 'enum') {
            const strVal = String(val);
            if (spec.choices && !spec.choices.includes(strVal)) {
                throw new BadRequestException(`参数 "${key}" 取值不合法，可选值: ${spec.choices.join(', ')}`);
            }
            normalized[key] = strVal;
        } else {
            const strVal = String(val).trim();
            if (key === 'boundary' && strVal) {
                let geo: any;
                try {
                    geo = JSON.parse(strVal);
                } catch {
                    throw new BadRequestException('参数 "boundary" 必须是合法的 GeoJSON 字符串');
                }
                if (!geo || typeof geo !== 'object') {
                    throw new BadRequestException('参数 "boundary" 必须是合法的 GeoJSON 对象');
                }
            }
            if (strVal !== '') {
                normalized[key] = strVal;
            }
        }
    }

    return normalized;
}
