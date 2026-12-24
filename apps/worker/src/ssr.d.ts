declare module "#nileo-ssr" {
  const renderer: { fetch(request: Request): Promise<Response> };
  export default renderer;
}
