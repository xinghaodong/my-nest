import AdmZip from 'adm-zip';
import { RouteWaypoint, ValidationReport } from './route-validator';
import { WaypointAction, sanitizeWaypointActions } from './waypoint-actions';

/**
 * DJI Matrice 4TD 真机/司空 2 WPML 1.0.6 枚举值
 * 已通过用户提供的司空 2 导出样例 `新建航点航线(13).kmz` 与 `航点航线测试.kmz` 逐字段核实确认
 */
export const MATRICE_4TD_WPML_ENUM = {
    namespace: 'http://www.dji.com/wpmz/1.0.6',
    droneEnumValue: 100,
    droneSubEnumValue: 1,
    payloadEnumValue: 99,
    payloadSubEnumValue: 2,
    payloadPositionIndex: 0,
} as const;

export interface BuildWpmlKmzInput {
    routeName?: string;
    author?: string;
    takeoffGroundHae: number;
    waypoints: RouteWaypoint[];
    report: ValidationReport;
    globalSpeed?: number;
    takeOffSecurityHeight?: number;
    globalRTHHeight?: number;
}

export interface BuildWpmlKmzResult {
    buffer: Buffer;
    fileName: string;
    templateKml: string;
    waylinesWpml: string;
}

function escapeXml(value: string): string {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function sanitizeFileName(raw: string): string {
    // 司空 2 导入拒绝含下划线 `_`、连字符 `-`、空格及特殊字符的 KMZ 文件名，仅保留中文、英文字母与数字
    const cleaned = String(raw || '')
        .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
        .slice(0, 48);
    return cleaned || 'M4TDRoute';
}

function fmtCoord(n: number, digits = 9): string {
    return Number(n).toFixed(digits);
}

function fmtNum(n: number, digits = 6): string {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return Number(v.toFixed(digits)).toString();
}

/**
 * 构建单个航点的 `<wpml:actionGroup>`（严格对齐 `航点航线测试.kmz` 真机字段）
 * 注意：
 * - `template.kml` 中的 `takePhoto` 不含 `<wpml:payloadLensIndex>`
 * - `waylines.wpml` 中的 `takePhoto` 包含 `<wpml:payloadLensIndex>visable,ir</wpml:payloadLensIndex>`
 */
function buildActionGroupXml(
    actions: WaypointAction[] | undefined,
    waypointIdx: number,
    actionGroupId: number,
    isWaylines: boolean,
): string {
    const clean = sanitizeWaypointActions(actions);
    if (clean.length === 0) return '';

    const actionNodes = clean
        .map((act, actionIdx) => {
            if (act.type === 'rotateYaw') {
                return `          <wpml:action>
            <wpml:actionId>${actionIdx}</wpml:actionId>
            <wpml:actionActuatorFunc>rotateYaw</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:aircraftHeading>${fmtNum(act.headingDeg, 3)}</wpml:aircraftHeading>
              <wpml:aircraftPathMode>counterClockwise</wpml:aircraftPathMode>
            </wpml:actionActuatorFuncParam>
          </wpml:action>`;
            }
            if (act.type === 'gimbalPitch') {
                return `          <wpml:action>
            <wpml:actionId>${actionIdx}</wpml:actionId>
            <wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:gimbalHeadingYawBase>north</wpml:gimbalHeadingYawBase>
              <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>
              <wpml:gimbalPitchRotateEnable>1</wpml:gimbalPitchRotateEnable>
              <wpml:gimbalPitchRotateAngle>${fmtNum(act.pitchDeg, 2)}</wpml:gimbalPitchRotateAngle>
              <wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable>
              <wpml:gimbalRollRotateAngle>0</wpml:gimbalRollRotateAngle>
              <wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable>
              <wpml:gimbalYawRotateAngle>0</wpml:gimbalYawRotateAngle>
              <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>
              <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>
              <wpml:payloadPositionIndex>${MATRICE_4TD_WPML_ENUM.payloadPositionIndex}</wpml:payloadPositionIndex>
            </wpml:actionActuatorFuncParam>
          </wpml:action>`;
            }
            if (act.type === 'hover') {
                return `          <wpml:action>
            <wpml:actionId>${actionIdx}</wpml:actionId>
            <wpml:actionActuatorFunc>hover</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:hoverTime>${fmtNum(act.hoverTimeSec, 2)}</wpml:hoverTime>
            </wpml:actionActuatorFuncParam>
          </wpml:action>`;
            }
            // takePhoto
            const lensLine = isWaylines
                ? `\n              <wpml:payloadLensIndex>visable,ir</wpml:payloadLensIndex>`
                : '';
            const suffixLine = act.fileSuffix
                ? `\n              <wpml:fileSuffix>${escapeXml(act.fileSuffix)}</wpml:fileSuffix>`
                : '';
            return `          <wpml:action>
            <wpml:actionId>${actionIdx}</wpml:actionId>
            <wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:payloadPositionIndex>${MATRICE_4TD_WPML_ENUM.payloadPositionIndex}</wpml:payloadPositionIndex>
              <wpml:useGlobalPayloadLensIndex>1</wpml:useGlobalPayloadLensIndex>${lensLine}${suffixLine}
            </wpml:actionActuatorFuncParam>
          </wpml:action>`;
        })
        .join('\n');

    return `        <wpml:actionGroup>
          <wpml:actionGroupId>${actionGroupId}</wpml:actionGroupId>
          <wpml:actionGroupStartIndex>${waypointIdx}</wpml:actionGroupStartIndex>
          <wpml:actionGroupEndIndex>${waypointIdx}</wpml:actionGroupEndIndex>
          <wpml:actionGroupMode>sequence</wpml:actionGroupMode>
          <wpml:actionTrigger>
            <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>
          </wpml:actionTrigger>
${actionNodes}
        </wpml:actionGroup>`;
}

/**
 * 构建 `wpmz/template.kml` 与 `wpmz/waylines.wpml` 并打包为 `.kmz`
 *
 * 高度基准说明：
 * - 当前规划器内部 `groundAsl` / `aslHeight` 均采样自本地 ALOS DEM (WGS84 椭球高 HAE，太原与 ASL 差 -18.4m)。
 * - 因此导出统一采用 `relativeToStartPoint`：每个航点高度 = `wp.aslHeight - takeoffGroundHae`，
 *   从源头避免 EGM96/HAE 混淆导致的 18.4m 高度偏差，飞控兼容性最稳妥。
 * - `takeOffRefPoint` 严格按 DJI 规范使用 `lat,lon,hae` 顺序；`<Point><coordinates>` 使用 `lon,lat`。
 */
export function buildDjiWpmlKmz(input: BuildWpmlKmzInput): BuildWpmlKmzResult {
    const {
        routeName = 'M4TDRoute',
        author = 'AI-Route-Planner',
        takeoffGroundHae,
        waypoints,
        report,
        takeOffSecurityHeight = 20,
        globalRTHHeight = 100,
    } = input;

    if (!Array.isArray(waypoints) || waypoints.length < 2) {
        throw new Error('航点数量不足，无法生成 WPML/KMZ');
    }

    const nowMs = Date.now();
    const safeSpeed = Math.max(
        1,
        Math.min(15, input.globalSpeed ?? waypoints[0]?.speed ?? 10),
    );
    const relHeights = waypoints.map(w => Math.max(5, w.aslHeight - takeoffGroundHae));
    const globalHeight = Math.round(relHeights[0] || 100);
    const startWp = waypoints[0];
    const safeRth = Math.max(globalRTHHeight, Math.round(Math.max(...relHeights) + 20));
    const safeSecurity = Math.max(20, Math.round(takeOffSecurityHeight));

    const missionConfigCommon = `      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>
      <wpml:finishAction>goHome</wpml:finishAction>
      <wpml:exitOnRCLost>goContinue</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>
      <wpml:takeOffSecurityHeight>${safeSecurity}</wpml:takeOffSecurityHeight>`;

    const droneAndPayload = `      <wpml:globalTransitionalSpeed>15</wpml:globalTransitionalSpeed>
      <wpml:globalRTHHeight>${safeRth}</wpml:globalRTHHeight>
      <wpml:droneInfo>
        <wpml:droneEnumValue>${MATRICE_4TD_WPML_ENUM.droneEnumValue}</wpml:droneEnumValue>
        <wpml:droneSubEnumValue>${MATRICE_4TD_WPML_ENUM.droneSubEnumValue}</wpml:droneSubEnumValue>
      </wpml:droneInfo>
      <wpml:waylineAvoidLimitAreaMode>0</wpml:waylineAvoidLimitAreaMode>
      <wpml:payloadInfo>
        <wpml:payloadEnumValue>${MATRICE_4TD_WPML_ENUM.payloadEnumValue}</wpml:payloadEnumValue>
        <wpml:payloadSubEnumValue>${MATRICE_4TD_WPML_ENUM.payloadSubEnumValue}</wpml:payloadSubEnumValue>
        <wpml:payloadPositionIndex>${MATRICE_4TD_WPML_ENUM.payloadPositionIndex}</wpml:payloadPositionIndex>
      </wpml:payloadInfo>`;

    // 1. wpmz/template.kml
    let tplActionGroupSeq = 0;
    const templatePlacemarks = waypoints
        .map((wp, idx) => {
            const relH = fmtNum(relHeights[idx], 6);
            const wpSpeed = fmtNum(Math.max(1, Math.min(21, wp.speed || safeSpeed)), 2);
            const agXml = buildActionGroupXml(wp.actions, idx, tplActionGroupSeq, false);
            if (agXml) tplActionGroupSeq++;
            const agBlock = agXml ? `\n${agXml}` : '';
            return `      <Placemark>
        <Point>
          <coordinates>
            ${fmtCoord(wp.lon)},${fmtCoord(wp.lat)}
          </coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
        <wpml:ellipsoidHeight>${relH}</wpml:ellipsoidHeight>
        <wpml:height>${relH}</wpml:height>
        <wpml:waypointSpeed>${wpSpeed}</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>
          <wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
          <wpml:waypointHeadingPoiIndex>0</wpml:waypointHeadingPoiIndex>
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>0.2</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>
        <wpml:useGlobalSpeed>1</wpml:useGlobalSpeed>
        <wpml:useGlobalHeadingParam>1</wpml:useGlobalHeadingParam>
        <wpml:useGlobalTurnParam>1</wpml:useGlobalTurnParam>
        <wpml:useStraightLine>1</wpml:useStraightLine>${agBlock}
        <wpml:isRisky>0</wpml:isRisky>
        <wpml:waypointWorkType>0</wpml:waypointWorkType>
      </Placemark>`;
        })
        .join('\n');

    const templateKml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${MATRICE_4TD_WPML_ENUM.namespace}">
  <Document>
    <wpml:author>${escapeXml(author)}</wpml:author>
    <wpml:createTime>${nowMs}</wpml:createTime>
    <wpml:updateTime>${nowMs}</wpml:updateTime>
    <wpml:missionConfig>
${missionConfigCommon}
      <wpml:takeOffRefPoint>${fmtCoord(startWp.lat, 6)},${fmtCoord(startWp.lon, 6)},${fmtCoord(takeoffGroundHae, 6)}</wpml:takeOffRefPoint>
      <wpml:takeOffRefPointYaw>0</wpml:takeOffRefPointYaw>
      <wpml:takeOffRefPointAGLHeight>0</wpml:takeOffRefPointAGLHeight>
${droneAndPayload}
    </wpml:missionConfig>
    <Folder>
      <wpml:templateType>waypoint</wpml:templateType>
      <wpml:templateId>0</wpml:templateId>
      <wpml:waylineCoordinateSysParam>
        <wpml:coordinateMode>WGS84</wpml:coordinateMode>
        <wpml:heightMode>relativeToStartPoint</wpml:heightMode>
      </wpml:waylineCoordinateSysParam>
      <wpml:autoFlightSpeed>${fmtNum(safeSpeed, 2)}</wpml:autoFlightSpeed>
      <wpml:globalHeight>${globalHeight}</wpml:globalHeight>
      <wpml:caliFlightEnable>0</wpml:caliFlightEnable>
      <wpml:gimbalPitchMode>manual</wpml:gimbalPitchMode>
      <wpml:globalWaypointHeadingParam>
        <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>
        <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>
        <wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint>
        <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
        <wpml:waypointHeadingPoiIndex>0</wpml:waypointHeadingPoiIndex>
      </wpml:globalWaypointHeadingParam>
      <wpml:globalWaypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:globalWaypointTurnMode>
      <wpml:globalUseStraightLine>1</wpml:globalUseStraightLine>
${templatePlacemarks}
      <wpml:payloadParam>
        <wpml:payloadPositionIndex>${MATRICE_4TD_WPML_ENUM.payloadPositionIndex}</wpml:payloadPositionIndex>
        <wpml:focusMode>firstPoint</wpml:focusMode>
        <wpml:meteringMode>average</wpml:meteringMode>
        <wpml:returnMode>singleReturnStrongest</wpml:returnMode>
        <wpml:samplingRate>240000</wpml:samplingRate>
        <wpml:scanningMode>repetitive</wpml:scanningMode>
        <wpml:imageFormat>visable,ir</wpml:imageFormat>
        <wpml:photoSize>default_l</wpml:photoSize>
      </wpml:payloadParam>
    </Folder>
  </Document>
</kml>
`;

    // 2. wpmz/waylines.wpml
    let wlActionGroupSeq = 0;
    const waylinePlacemarks = waypoints
        .map((wp, idx) => {
            const relH = fmtNum(relHeights[idx], 6);
            const wpSpeed = fmtNum(Math.max(1, Math.min(21, wp.speed || safeSpeed)), 2);
            const agXml = buildActionGroupXml(wp.actions, idx, wlActionGroupSeq, true);
            if (agXml) wlActionGroupSeq++;
            const agBlock = agXml ? `\n${agXml}` : '';
            return `      <Placemark>
        <Point>
          <coordinates>
            ${fmtCoord(wp.lon)},${fmtCoord(wp.lat)}
          </coordinates>
        </Point>
        <wpml:index>${idx}</wpml:index>
        <wpml:executeHeight>${relH}</wpml:executeHeight>
        <wpml:waypointSpeed>${wpSpeed}</wpml:waypointSpeed>
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>
          <wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint>
          <wpml:waypointHeadingAngleEnable>0</wpml:waypointHeadingAngleEnable>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
          <wpml:waypointHeadingPoiIndex>0</wpml:waypointHeadingPoiIndex>
        </wpml:waypointHeadingParam>
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>0</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>
        <wpml:useStraightLine>1</wpml:useStraightLine>${agBlock}
        <wpml:waypointGimbalHeadingParam>
          <wpml:waypointGimbalPitchAngle>0</wpml:waypointGimbalPitchAngle>
          <wpml:waypointGimbalYawAngle>0</wpml:waypointGimbalYawAngle>
        </wpml:waypointGimbalHeadingParam>
        <wpml:isRisky>0</wpml:isRisky>
        <wpml:waypointWorkType>0</wpml:waypointWorkType>
      </Placemark>`;
        })
        .join('\n');

    const waylinesWpml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${MATRICE_4TD_WPML_ENUM.namespace}">
  <Document>
    <wpml:missionConfig>
${missionConfigCommon}
${droneAndPayload}
    </wpml:missionConfig>
    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>
      <wpml:waylineId>0</wpml:waylineId>
      <wpml:distance>${fmtNum(report.totalDistanceM, 3)}</wpml:distance>
      <wpml:duration>${fmtNum(report.estimatedTimeSec, 3)}</wpml:duration>
      <wpml:autoFlightSpeed>${fmtNum(safeSpeed, 2)}</wpml:autoFlightSpeed>
      <wpml:realTimeFollowSurfaceByFov>0</wpml:realTimeFollowSurfaceByFov>
${waylinePlacemarks}
    </Folder>
  </Document>
</kml>
`;

    // 3. 打包为标准 DJI .kmz (仅包含 wpmz/template.kml 与 wpmz/waylines.wpml)
    const zip = new AdmZip();
    zip.addFile('wpmz/template.kml', Buffer.from(templateKml, 'utf8'));
    zip.addFile('wpmz/waylines.wpml', Buffer.from(waylinesWpml, 'utf8'));
    const buffer = zip.toBuffer();

    const baseName = sanitizeFileName(routeName);
    const suffix = report.isSimulated ? '模拟' : '';
    const fileName = `${baseName}${suffix}.kmz`;

    return {
        buffer,
        fileName,
        templateKml,
        waylinesWpml,
    };
}
