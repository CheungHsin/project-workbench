/** 将旧版单命令项目与额外入口统一为独立服务，主服务保持固定标识。 */
export function getProjectServices(project) {
  return [
    {
      id: 'main',
      name: project.serviceName || '主服务',
      path: project.path,
      command: project.command || '',
      port: project.port ?? null,
      technology: project.technology || '自定义',
    },
    ...(project.launchMode !== 'single' && Array.isArray(project.services)
      ? project.services.slice(0, 7)
      : []
    ).map((service) => ({
      id: service.id,
      name: service.name,
      path: service.path,
      command: service.command || '',
      port: service.port ?? null,
      technology: service.technology || '自定义',
    })),
  ];
}
