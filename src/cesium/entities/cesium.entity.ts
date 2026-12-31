import { Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn, OneToMany } from 'typeorm';
import { Waypoint } from './waypoint.entity';

// 航线名称  航点数量 航线预估时间 状态 创建时间 更新时间
@Entity()
export class Cesium {
    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    name: string;

    @Column()
    pointNum: number;

    @Column()
    time: number;

    @Column()
    status: number;

    @Column()
    speed: string;

    @Column()
    trackmileage: string;

    @Column({ name: 'height_mode', type: 'varchar', length: 16, default: 'RELATIVE' })
    heightMode: 'RELATIVE' | 'ASL';

    @Column({ name: 'return_to_home', type: 'boolean', default: false })
    returnToHome: boolean;

    @Column({ name: 'cruise_height', type: 'double precision', nullable: true })
    cruiseHeight: number | null;

    @Column({ name: 'safety_margin', type: 'double precision', default: 30 })
    safetyMargin: number;

    @Column({ name: 'is_simulated', type: 'boolean', default: false })
    isSimulated: boolean;

    @Column({ name: 'validation_passed', type: 'boolean', default: true })
    validationPassed: boolean;

    @Column({ name: 'data_version', type: 'varchar', length: 64, nullable: true })
    dataVersion: string | null;

    @Column({ name: 'dock_name', type: 'varchar', length: 128, nullable: true })
    dockName: string | null;

    @Column({ name: 'end_name', type: 'varchar', length: 128, nullable: true })
    endName: string | null;

    @Column({ name: 'via_roads', type: 'json', nullable: true })
    viaRoads: string[] | null;

    @Column({ name: 'target_points', type: 'json', nullable: true })
    targetPoints: Array<{ name?: string; lon: number; lat: number }> | null;

    @Column({ name: 'input_hash', type: 'varchar', length: 32, nullable: true })
    inputHash: string | null;

    @Column({ name: 'action_waypoint_count', type: 'int', default: 0 })
    actionWaypointCount: number;

    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;

    @UpdateDateColumn({ type: 'timestamp' })
    updated_at: Date;

    @OneToMany(() => Waypoint, waypoint => waypoint.route)
    tempWaypoints: Waypoint[];
}
