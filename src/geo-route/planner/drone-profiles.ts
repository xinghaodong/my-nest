export interface DroneProfile {
    id: string;
    name: string;
    nominalMaxFlightTimeSec: number;
    usableFlightTimeSec: number;
    maxHorizontalSpeedMps: number;
    defaultCruiseSpeedMps: number;
    maxAscentSpeedMps: number;
    maxDescentSpeedMps: number;
    maxWindResistanceMps: number;
    maxDistanceM: number;
    maxWaypoints: number;
    batteryWh: number;
    reserveBatteryPct: number;
    verticalSafetyMarginM: number;
    groundClearanceM: number;
}

/**
 * 目标机型配置: DJI Matrice 4TD (M4TD)
 * 规划校验采用保守值（预留约 30%~35% 返航/抗风/低温安全余量）
 */
export const MATRICE_4TD_PROFILE: DroneProfile = {
    id: 'matrice-4td',
    name: 'DJI Matrice 4TD',
    nominalMaxFlightTimeSec: 49 * 60, // 标准桨无风标称 49 min
    usableFlightTimeSec: 32 * 60,     // 保守可用时长 32 min
    maxHorizontalSpeedMps: 21,        // 官方最大前飞 21 m/s
    defaultCruiseSpeedMps: 10,        // 默认规划巡航速度 10 m/s
    maxAscentSpeedMps: 5,             // 保守规划爬升率（官方最大 10 m/s）
    maxDescentSpeedMps: 4,            // 保守规划下降率（官方最大 8 m/s）
    maxWindResistanceMps: 12,         // 最大抗风 12 m/s
    maxDistanceM: 35000,              // 无风标称航程 35 km
    maxWaypoints: 99,                 // 跨飞控版本安全上限
    batteryWh: 149.9,                 // 6768 mAh / 149.9 Wh
    reserveBatteryPct: 30,            // 预留 30% 返航与应急电量
    verticalSafetyMarginM: 15,        // 障碍物顶部垂直安全净距 (m)
    groundClearanceM: 25,             // 最低离地安全净空 (m)
};
