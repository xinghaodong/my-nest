FROM my-nodeodm-cpu:base-20261212

# Obj2Tiles v1.12.0 + libktx.so（须放同一目录，见 docs/nodeodm-pointcloud/TILE-PIPELINE-V7-2026-12-14.md）
COPY obj2tiles-v1.12.0/Obj2Tiles /code/SuperBuild/install/bin/Obj2Tiles
COPY obj2tiles-v1.12.0/libktx.so /code/SuperBuild/install/bin/libktx.so

# 并入 split 原点/ENU 对齐补丁 + 延迟子块 3D Tiles 至全块完成后双约束裁剪 + KTX2/WebP 参数 + 失败硬校验
COPY ogctiles.py /code/opendm/ogctiles.py
COPY splitmerge.py /code/stages/splitmerge.py

RUN chmod +x /code/SuperBuild/install/bin/Obj2Tiles \
    && chmod 644 /code/SuperBuild/install/bin/libktx.so /code/opendm/ogctiles.py /code/stages/splitmerge.py

ENV OBJ2TILES_KTX=/code/SuperBuild/install/bin/libktx.so \
    ODM_3D_TILES_LEAF=32 \
    ODM_3D_TILES_MAX_FINEST=6
