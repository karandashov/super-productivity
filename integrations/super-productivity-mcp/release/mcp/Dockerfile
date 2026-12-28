FROM python:3.13-slim
WORKDIR /app
COPY pyproject.toml LICENSE.txt ./
COPY superproductivity_mcp ./superproductivity_mcp
RUN python -m pip install --no-cache-dir . && useradd --create-home bridge
USER bridge
ENTRYPOINT ["python", "-m", "superproductivity_mcp.entrypoint"]
