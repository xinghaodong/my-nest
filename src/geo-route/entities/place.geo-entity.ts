import { Column, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 地点库实体 (OSM 地名 + 自维护起降点, PostgreSQL + PostGIS, 连接名: geo)
 */
@Entity({ name: 'places' })
export class PlaceGeo {
    @PrimaryGeneratedColumn({ type: 'bigint' })
    id: string;

    @Column({ type: 'varchar', length: 128 })
    name: string;

    @Column({ type: 'jsonb', default: () => `'[]'::jsonb` })
    aliases: string[];

    @Column({
        type: 'geometry',
        spatialFeatureType: 'PointZ',
        srid: 4326,
    })
    geom: any;

    @Column({ type: 'varchar', length: 30, default: 'landmark' })
    type: string;

    @Column({ type: 'varchar', length: 50, default: 'osm' })
    source: string;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
