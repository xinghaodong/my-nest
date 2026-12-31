import { Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Cesium } from './cesium.entity';
@Entity()
export class Waypoint {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ type: 'int', default: 0 })
    seq: number;

    @Column('decimal', { precision: 18, scale: 15 })
    latitude: number;

    @Column('decimal', { precision: 18, scale: 15 })
    longitude: number;

    // 相对/设定高度（兼容历史字段，改为 double precision 避免丢失小数）
    @Column({ type: 'double precision' })
    height: number;

    @Column({ name: 'asl_height', type: 'double precision', nullable: true })
    aslHeight: number | null;

    @Column({ name: 'ground_asl', type: 'double precision', nullable: true })
    groundAsl: number | null;

    @Column({ type: 'double precision', nullable: true })
    speed: number | null;

    @Column({ type: 'double precision', nullable: true })
    heading: number | null;

    @Column({ type: 'json', nullable: true })
    actions: any[] | null;

    @ManyToOne(() => Cesium, cesium => cesium.tempWaypoints, {
        onDelete: 'CASCADE', // 数据库级联删除
        cascade: ['insert'], // 只自动保存新航线
    })
    @JoinColumn({ name: 'route_id' }) // 明确指定外键列名
    route: Cesium;
}
