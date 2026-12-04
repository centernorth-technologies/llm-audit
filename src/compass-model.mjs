import * as THREE from 'three';
import {mergeVertices} from 'three/addons/utils/BufferGeometryUtils.js';
import {brandPaths,pathCommands} from './brand-paths.mjs';
import {createCompassMaterials} from './compass-materials.mjs';
export const compassGeometryProfiles={master:{depth:.28,curveSegments:192,bevelSegments:10},production:{depth:.28,curveSegments:96,bevelSegments:6}};
export function vectorShape(path){const shape=new THREE.Shape();for(const [cmd,...p]of pathCommands(path)){const xy=[];for(let i=0;i<p.length;i+=2)xy.push((p[i]-627)/210,(599-p[i+1])/210);if(cmd==='M')shape.moveTo(...xy);else if(cmd==='L')shape.lineTo(...xy);else if(cmd==='C')shape.bezierCurveTo(...xy);else shape.closePath()}return shape}
// Match coincident positions at 1e-5 world units; the general Three.js helper
// buckets at 1e-2, which merges adjacent vertices on these fine bevels.
export function smoothCompassNormals(geometry){
 const p=geometry.getAttribute('position'),faces=[],map=new Map(),keys=[],a=new THREE.Vector3(),b=new THREE.Vector3(),c=new THREE.Vector3(),u=new THREE.Vector3(),v=new THREE.Vector3();
 for(let i=0;i<p.count;i+=3){a.fromBufferAttribute(p,i);b.fromBufferAttribute(p,i+1);c.fromBufferAttribute(p,i+2);const n=new THREE.Vector3().crossVectors(u.subVectors(b,a),v.subVectors(c,a)).normalize();faces.push(n);for(let j=0;j<3;j++){const k=[p.getX(i+j),p.getY(i+j),p.getZ(i+j)].map(x=>Math.round(x*1e5)).join(',');keys[i+j]=k;if(!map.has(k))map.set(k,[]);map.get(k).push(n)}}
 const out=new Float32Array(p.count*3),sum=new THREE.Vector3();for(let i=0;i<p.count;i++){sum.set(0,0,0);const n=faces[Math.floor(i/3)];for(const other of map.get(keys[i]))if(n.dot(other)>.5)sum.add(other);sum.normalize().toArray(out,i*3)}geometry.setAttribute('normal',new THREE.BufferAttribute(out,3));return geometry;
}
export function createCompass({quality='production',brushedTexture=null}={}){
 const profile=compassGeometryProfiles[quality];if(!profile)throw Error('Unknown compass geometry profile');
 const model=new THREE.Group();model.name='CenterNorth_Official_Compass';const m=createCompassMaterials(brushedTexture);
 for(const part of brandPaths){const needle=part.name.includes('needle'),raw=new THREE.ExtrudeGeometry(vectorShape(part.path),{...profile,steps:1,bevelEnabled:true,bevelThickness:needle?.012:.026,bevelSize:needle?.004:part.name.includes('ring')?.014:.01});raw.translate(0,0,-profile.depth/2);const normals=smoothCompassNormals(raw);
 // Keep machined front/back planes planar. Averaging cap normals with bevels
 // creates false triangular reflections across the large cap tessellation.
 const pos=normals.getAttribute('position'),normal=normals.getAttribute('normal'),cap=raw.groups.filter(g=>g.materialIndex===0);
 for(const group of cap)for(let i=group.start;i<group.start+group.count;i++)normal.setXYZ(i,0,0,pos.getZ(i)>0?1:-1);
 const end=profile.depth/2+(needle?.012:.026);for(let i=0;i<pos.count;i++)if(Math.abs(Math.abs(pos.getZ(i))-end)<1e-5)normal.setXYZ(i,0,0,pos.getZ(i)>0?1:-1);
 const geometry=mergeVertices(normals,1e-5);geometry.normalizeNormals();raw.dispose();if(normals!==raw)normals.dispose();const mesh=new THREE.Mesh(geometry,part.color==='green'?m.emerald:m.titanium);mesh.name=part.name;model.add(mesh)}
 for(const [i,pts]of [[[125,599],[540,516],[627,599]],[[627,599],[725.116,517],[1129,599],[746,652],[725.113,688]]].entries()){const shape=new THREE.Shape();pts.forEach(([x,y],j)=>shape[j?'lineTo':'moveTo']((x-627)/210,(599-y)/210));shape.closePath();const geo=new THREE.ShapeGeometry(shape),mesh=new THREE.Mesh(geo,m.facet);mesh.position.z=profile.depth/2+.0265;mesh.name=`Official_star_facet_${i}`;model.add(mesh)}
 model.userData={brand:'CenterNorth Technologies',source:'CenterNorth-Tech-Compas-logo.png',sourceSize:[1254,1254],geometry:'Four directional points, four separated ring quadrants, native-resolution fitted vector needle edges',profile:quality,license:'CenterNorth Technologies supplied brand artwork'};return model;
}
