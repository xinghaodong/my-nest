FROM webodm/nodeodx:latest

# 复用 Obj2Tiles v1.12.0 + libktx.so 覆盖 ODX 原版 v1.5.0（无需改 ogctiles.py 调用路径）
COPY nodeodm/obj2tiles-v1.12.0/Obj2Tiles /code/SuperBuild/install/bin/Obj2Tiles
COPY nodeodm/obj2tiles-v1.12.0/libktx.so /code/SuperBuild/install/bin/libktx.so

# 移植自研 3D Tiles 管线补丁（modules/ogctiles.py）与延迟子块瓦片补丁（stages/splitmerge.py）
COPY nodeodx/ogctiles.py /code/modules/ogctiles.py
COPY nodeodx/splitmerge.py /code/stages/splitmerge.py

# 替换为 ODM v13.8 的 PoissonRecon + 适配脚本（支持 --threads / --bType 2 / --linearFit）
COPY nodeodx/PoissonRecon /code/SuperBuild/install/bin/PoissonRecon
COPY nodeodx/mesh.py /code/modules/mesh.py

RUN chmod +x /code/SuperBuild/install/bin/Obj2Tiles /code/SuperBuild/install/bin/PoissonRecon \
    && chmod 644 /code/SuperBuild/install/bin/libktx.so /code/modules/ogctiles.py /code/stages/splitmerge.py /code/modules/mesh.py

ENV OBJ2TILES_KTX=/code/SuperBuild/install/bin/libktx.so \
    ODM_3D_TILES_LEAF=32 \
    ODM_3D_TILES_MAX_FINEST=6 \
    ODM_3D_TILES_KTX2_THREADS=6
