// 测试用查询串重新加载模块，隔离单例状态。
declare module '*stage-bus.js?hung' { export * from '#core/stage-bus.js' }
declare module '*stage-bus.js?partial' { export * from '#core/stage-bus.js' }
declare module '*store-sync.js?stamp-retry' { export * from '#core/store-sync.js' }
declare module '*store-sync.js?legacy-empty' { export * from '#core/store-sync.js' }
declare module '*store-sync.js?interrupted' { export * from '#core/store-sync.js' }
declare module '*store-sync.js?dirty-miss' { export * from '#core/store-sync.js' }
declare module '*store-sync.js?hydrate-throw' { export * from '#core/store-sync.js' }
declare module '*store-sync.js?corrupt-events' { export * from '#core/store-sync.js' }
