import { Column, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 障碍物实体 (PostgreSQL + PostGIS, 连接名: geo)
 * 顶高 top_height = ground_height + height (数据库 GENERATED ALWAYS 列)
 */
@Entity({ name: 'obstacles' })
export class ObstacleGeo {
    @PrimaryGeneratedColumn({ type: 'bigint' })
    id: string;

    @Column({ type: 'varchar', length: 128 })
    name: string;

    @Column({ type: 'varchar', length: 30, default: 'building' })
    type: string;

    @Column({
        type: 'geometry',
        spatialFeatureType: 'Geometry',
        srid: 4326,
    })
    geom: any;

    @Column({ name: 'ground_height', type: 'double precision', default: 0 })
    groundHeight: number;

    @Column({ type: 'double precision', default: 0 })
    height: number;

    @Column({
        name: 'top_height',
        type: 'double precision',
        insert: false,
        update: false,
    })
    topHeight: number;

    @Column({ type: 'varchar', length: 50, default: 'simulated' })
    source: string;

    @Column({ name: 'is_simulated', type: 'boolean', default: true })
    isSimulated: boolean;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
