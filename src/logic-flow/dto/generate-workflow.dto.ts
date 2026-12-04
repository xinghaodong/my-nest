import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class GenerateWorkflowDto {
    @IsString({ message: '请输入流程描述' })
    @MinLength(2, { message: '流程描述至少需要 2 个字符' })
    @MaxLength(3000, { message: '流程描述不能超过 3000 个字符' })
    prompt: string;

    @IsOptional()
    formId?: number | null;

    @IsOptional()
    @IsIn(['bezier', 'polyline', 'line'], { message: '连线风格仅支持 bezier、polyline、line' })
    edgeType?: 'bezier' | 'polyline' | 'line';

    @IsOptional()
    currentGraph?: {
        nodes?: any[];
        edges?: any[];
    } | null;

    @IsOptional()
    @IsString()
    currentName?: string;
}
