import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Not, Repository } from 'typeorm';
import { sanitizeWaypointActions } from '../geo-route/planner/waypoint-actions';
import { CreateCesiumDto, CreateWaypointDto } from './dto/create-cesium.dto';
import { UpdateCesiumDto } from './dto/update-cesium.dto';
import { Cesium } from './entities/cesium.entity';
import { Waypoint } from './entities/waypoint.entity';

@Injectable()
export class CesiumService {
    constructor(
        @InjectRepository(Cesium)
        private cesiumRepository: Repository<Cesium>,

        @InjectRepository(Waypoint)
        private waypointRepository: Repository<Waypoint>,

        private readonly dataSource: DataSource,
    ) {}

    private buildWaypointEntities(dtos: CreateWaypointDto[], route: Cesium): Waypoint[] {
        return dtos.map((dto, index) => {
            const cleanActions = sanitizeWaypointActions(dto.actions);
            return this.waypointRepository.create({
                seq: Number.isFinite(dto.seq) ? Number(dto.seq) : index + 1,
                latitude: dto.latitude,
                longitude: dto.longitude,
                height: dto.height,
                aslHeight: dto.aslHeight ?? null,
                groundAsl: dto.groundAsl ?? null,
                speed: dto.speed ?? null,
                heading: dto.heading ?? null,
                actions: cleanActions,
                route,
            });
        });
    }

    private countActionWaypoints(dtos?: CreateWaypointDto[]): number {
        if (!Array.isArray(dtos)) return 0;
        return dtos.filter(d => sanitizeWaypointActions(d.actions).length > 0).length;
    }

    private async findOneWithSortedWaypoints(id: number, repo = this.cesiumRepository): Promise<Cesium | null> {
        const cesium = await repo.findOne({
            where: { id },
            relations: ['tempWaypoints'],
        });
        if (cesium?.tempWaypoints) {
            cesium.tempWaypoints.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0) || a.id - b.id);
        }
        return cesium;
    }

    async create(createCesiumDto: CreateCesiumDto) {
        if (!createCesiumDto.tempWaypoints || createCesiumDto.tempWaypoints.length < 2) {
            throw new HttpException('航线至少需要包含 2 个航点', HttpStatus.BAD_REQUEST);
        }

        const existingCesium = await this.cesiumRepository.findOneBy({ name: createCesiumDto.name });
        if (existingCesium) {
            throw new HttpException('航线名称已存在，请换个名称或选择覆盖更新', HttpStatus.BAD_REQUEST);
        }

        const actionWaypointCount = this.countActionWaypoints(createCesiumDto.tempWaypoints);

        return this.dataSource.transaction(async manager => {
            const cRepo = manager.getRepository(Cesium);
            const wRepo = manager.getRepository(Waypoint);

            const { id: _ignoreId, tempWaypoints: rawWps, created_at: _c, updated_at: _u, ...mainData } = createCesiumDto;
            const cesiumEntity = cRepo.create({
                ...mainData,
                pointNum: rawWps!.length,
                actionWaypointCount,
            });
            const savedCesium = await cRepo.save(cesiumEntity);

            const waypointEntities = this.buildWaypointEntities(rawWps!, savedCesium);
            await wRepo.save(waypointEntities);

            return this.findOneWithSortedWaypoints(savedCesium.id, cRepo);
        });
    }

    async findAll(page: number, pageSize: number): Promise<{ list: Cesium[]; total: number }> {
        const safePage = Math.max(1, Number(page) || 1);
        const safeSize = Math.min(100, Math.max(1, Number(pageSize) || 10));
        const [list, total] = await this.cesiumRepository.findAndCount({
            skip: (safePage - 1) * safeSize,
            take: safeSize,
            order: { updated_at: 'DESC', id: 'DESC' },
        });
        return { list, total };
    }

    async findOne(id: number) {
        const numId = Number(id);
        if (!Number.isFinite(numId) || numId <= 0) {
            throw new HttpException('无效的航线 ID', HttpStatus.BAD_REQUEST);
        }
        const cesium = await this.findOneWithSortedWaypoints(numId);
        if (!cesium) {
            throw new HttpException('未找到航线', HttpStatus.NOT_FOUND);
        }
        return cesium;
    }

    async update(id: number, updateCesiumDto: UpdateCesiumDto) {
        const numId = Number(id);
        if (!Number.isFinite(numId) || numId <= 0) {
            throw new HttpException('无效的航线 ID', HttpStatus.BAD_REQUEST);
        }

        const existing = await this.cesiumRepository.findOneBy({ id: numId });
        if (!existing) {
            throw new HttpException('未找到航线', HttpStatus.NOT_FOUND);
        }

        if (updateCesiumDto.name) {
            const dup = await this.cesiumRepository.findOne({
                where: { name: updateCesiumDto.name, id: Not(numId) },
            });
            if (dup) {
                throw new HttpException('航线名称已存在，请换个名称', HttpStatus.BAD_REQUEST);
            }
        }

        return this.dataSource.transaction(async manager => {
            const cRepo = manager.getRepository(Cesium);
            const wRepo = manager.getRepository(Waypoint);

            const { id: _ignoreId, tempWaypoints, created_at: _c, updated_at: _u, ...updateData } = updateCesiumDto;
            const patch: Partial<Cesium> = { ...updateData };

            if (Array.isArray(tempWaypoints)) {
                patch.pointNum = tempWaypoints.length;
                patch.actionWaypointCount = this.countActionWaypoints(tempWaypoints);
            }

            await cRepo.update(numId, patch);
            const refreshed = await cRepo.findOneBy({ id: numId });
            if (!refreshed) {
                throw new HttpException('未找到航线', HttpStatus.NOT_FOUND);
            }

            if (Array.isArray(tempWaypoints)) {
                await wRepo.delete({ route: { id: numId } });
                if (tempWaypoints.length > 0) {
                    const waypointEntities = this.buildWaypointEntities(tempWaypoints, refreshed);
                    await wRepo.save(waypointEntities);
                }
            }

            return this.findOneWithSortedWaypoints(numId, cRepo);
        });
    }

    async remove(id: number) {
        const numId = Number(id);
        if (!Number.isFinite(numId) || numId <= 0) {
            throw new HttpException('无效的航线 ID', HttpStatus.BAD_REQUEST);
        }
        const result = await this.cesiumRepository.delete(numId);
        if (result.affected === 0) {
            throw new HttpException('未找到航线', HttpStatus.NOT_FOUND);
        }
        return { deleted: true, id: numId };
    }
}
