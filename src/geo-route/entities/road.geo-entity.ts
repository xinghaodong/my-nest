import { Column, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * 路网实体 (OSM 导入, PostgreSQL + PostGIS, 连接名: geo)
 */
@Entity({ name: 'roads' })
export class RoadGeo {
    @PrimaryGeneratedColumn({ type: 'bigint' })
    id: string;

    @Column({ type: 'varchar', length: 128, nullable: true })
    name: string | null;

    @Column({ name: 'name_zh', type: 'varchar', length: 128, nullable: true })
    nameZh: string | null;

    @Column({
        type: 'geometry',
        spatialFeatureType: 'LineStringZ',
        srid: 4326,
    })
    geom: any;

    @Column({ name: 'road_class', type: 'varchar', length: 40, default: 'unclassified' })
    roadClass: string;

    @Column({ type: 'varchar', length: 50, default: 'osm' })
    source: string;

    @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
    updatedAt: Date;
}
