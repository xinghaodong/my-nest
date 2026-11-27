import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { FieldMetadata, TableConfig, UiConfig } from '../interfaces/field-metadata.interface';

@Entity('crud_page')
export class CrudPage {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ length: 100, unique: true })
    code: string;

    @Column({ length: 200 })
    name: string;

    @Column({ type: 'text', nullable: true })
    description?: string;

    @Column({ name: 'fields_ir', type: 'json' })
    fieldsIr: FieldMetadata[];

    @Column({ name: 'table_config', type: 'json', nullable: true })
    tableConfig?: TableConfig | Record<string, any>;

    @Column({ name: 'form_schema', type: 'json', nullable: true })
    formSchema?: any[];

    @Column({ name: 'ui_config', type: 'json', nullable: true })
    uiConfig?: UiConfig | Record<string, any>;

    @Column({ name: 'form_design_id', type: 'bigint', nullable: true })
    formDesignId?: number | null;

    @Column({ length: 20, default: '1' })
    status: string;

    @Column({ name: 'created_by', length: 100, nullable: true })
    createdBy?: string;

    @CreateDateColumn({ type: 'timestamp' })
    created_at: Date;

    @UpdateDateColumn({ type: 'timestamp' })
    updated_at: Date;
}
