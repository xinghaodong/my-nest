import { Column, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 禁飞区实体 (PostgreSQL + PostGIS, 连接名: geo)
 * 故意使用 .geo-entity.ts 后缀，避免被默认 MySQL 连接的 entity 通配符扫描加载
 */
@Entity({ name: 'no_fly_zones' })
export class NoFlyZoneGeo {
    @PrimaryGeneratedColumn({ type: 'bigint' })
    id: string;

    @Column({ type: 'varchar', length: 128 })
    name: string;

    @Column({
        type: 'geometry',
        spatialFeatureType: 'Polygon',
        srid: 4326,
    })
    geom: any;

    @Column({ name: 'min_height', type: 'double precision', default: 0 })
    minHeight: number;

    @Column({ name: 'max_height', type: 'double precision', default: 500 })
    maxHeight: number;

    @Column({ name: 'height_mode', type: 'varchar', length: 20, default: 'ASL' })
    heightMode: string;

    @Column({ type: 'varchar', length: 20, default: 'forbidden' })
    level: string;

    @Column({ type: 'varchar', length: 50, default: 'simulated' })
    source: string;

    @Column({ name: 'is_simulated', type: 'boolean', default: true })
    isSimulated: boolean;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
