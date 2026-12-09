import { BadRequestException } from '@nestjs/common';
import {
    BLOCKED_ODM_OPTION_NAMES,
    FALLBACK_RAW_NODEODM_OPTIONS,
    enrichNodeOdmOptions,
    parseOdmDomainBounds,
    validateAndNormalizeOdmOptions,
} from './odm-options.catalog';

describe('ODM Options Catalog & Validator', () => {
    const schema = enrichNodeOdmOptions(FALLBACK_RAW_NODEODM_OPTIONS);

    it('should filter out blocked options and provide Chinese labels', () => {
        const names = new Set(schema.map((item) => item.name));
        for (const blocked of BLOCKED_ODM_OPTION_NAMES) {
            expect(names.has(blocked)).toBe(false);
        }

        const octree = schema.find((item) => item.name === 'mesh-octree-depth');
        expect(octree).toBeDefined();
        expect(octree?.min).toBe(1);
        expect(octree?.max).toBe(14);
        expect(octree?.defaultValue).toBe(11);
        expect(octree?.group).toBe('mesh_texture');
        expect(octree?.dangerWarning).toBeTruthy();
    });

    it('should parse numeric domain bounds properly', () => {
        expect(parseOdmDomainBounds('int', 'integer: 1 <= x <= 14')).toEqual({
            min: 1,
            max: 14,
            step: 1,
        });
        expect(parseOdmDomainBounds('float', 'float > 0.0')).toEqual({
            min: 0.01,
            step: 0.1,
        });
        expect(parseOdmDomainBounds('enum', ['low', 'medium'])).toEqual({
            choices: ['low', 'medium'],
        });
    });

    it('should validate and normalize valid odmOptions JSON string', () => {
        const result = validateAndNormalizeOdmOptions(
            JSON.stringify({
                'pc-quality': 'medium',
                'mesh-octree-depth': '10',
                'skip-orthophoto': false,
                'orthophoto-png': 'true',
                'auto-boundary': true,
                crop: '2.5',
            }),
            schema,
        );

        expect(result).toEqual({
            'pc-quality': 'medium',
            'mesh-octree-depth': 10,
            'skip-orthophoto': false,
            'orthophoto-png': true,
            'auto-boundary': true,
            crop: 2.5,
        });
    });

    it('should reject blocked, unknown, out-of-range, or invalid enum options', () => {
        expect(() => validateAndNormalizeOdmOptions({ 'copy-to': '/tmp/x' }, schema)).toThrow(
            BadRequestException,
        );
        expect(() => validateAndNormalizeOdmOptions({ 'unknown-flag': true }, schema)).toThrow(
            BadRequestException,
        );
        expect(() => validateAndNormalizeOdmOptions({ 'mesh-octree-depth': 20 }, schema)).toThrow(
            BadRequestException,
        );
        expect(() => validateAndNormalizeOdmOptions({ 'pc-quality': 'super-ultra' }, schema)).toThrow(
            BadRequestException,
        );
        expect(() => validateAndNormalizeOdmOptions('not-json', schema)).toThrow(
            BadRequestException,
        );
    });
});
