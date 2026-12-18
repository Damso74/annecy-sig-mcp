type Point={lat:number,lon:number}
export function mobilite(a:Point & {rayon?:number,destination?:Point}):Promise<unknown>
