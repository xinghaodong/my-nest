import { Column, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 可飞航路走廊实体 (第三期启用, PostgreSQL + PostGIS, 连接名: geo)
 */
@Entity({ name: 'corridors' })
export class CorridorGeo {
    @PrimaryGeneratedColumn({ type: 'bigint' })
    id: string;

    @Column({ type: 'varchar', length: 128 })
    name: string;

    @Column({
        type: 'geometry',
        spatialFeatureType: 'LineString',
        srid: 4326,
    })
    geom: any;

    @Column({ type: 'double precision', default: 100 })
    width: number;

    @Column({ name: 'min_height', type: 'double precision', default: 50 })
    minHeight: number;

    @Column({ name: 'max_height', type: 'double precision', default: 300 })
    maxHeight: number;

    @Column({ type: 'varchar', length: 50, default: 'manual' })
    source: string;

    @Column({ name: 'is_simulated', type: 'boolean', default: true })
    isSimulated: boolean;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
