// 原生 tsc 只识别组件入口，组件及模板由 vue-tsc 独立检查。
declare module '*.vue' {
  const component: import('vue').DefineComponent;
  export default component;
}
