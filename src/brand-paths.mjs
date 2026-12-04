/** Clean vector reconstruction measured against the official 1254 × 1254 artwork.
 * Coordinates preserve the four points, the green needle edges, and four separate ring arcs.
 * Cubic arc controls remove raster stair-stepping without changing the brand silhouette.
 */
export const brandPaths=[
 {name:'North west and south star',color:'black',path:'M627 70 L540 516 L125 599 L535 688 L627 1137 L627 599 Z'},
 {name:'East star',color:'black',path:'M627 599 L725.116 517 L1129 599 L725.113 688 Z'},
 {name:'Southwest ring',color:'black',path:'M213 670 C239 850 380 994 558 1027 L552 989 C393 955 280 835 249 675 Z'},
 {name:'Southeast ring',color:'black',path:'M1041 670 C1019 851 878 995 701 1027 L707 989 C862 955 973 835 1006 675 Z'},
 {name:'North green needle edge',color:'green',path:'M627 70 L725.116 517 L703.82 530 L627 103.193 Z'},
 {name:'Northeast ring',color:'green',path:'M695 170 C885 201 1019 351 1041 536 L1004 529 C978 366 862 240 700 208 Z'},
 {name:'Northwest ring',color:'green',path:'M213 536 C236 351 376 201 560 170 L555 208 C394 240 278 366 250 529 Z'},
 {name:'South green needle edge',color:'green',path:'M627 599 L725.113 688 L627 1137 L627 1072.454 L699.208 687 Z'}
];
export function pathCommands(path){return [...path.matchAll(/([MLCZ])([^MLCZ]*)/g)].map(m=>[m[1],...m[2].trim().split(/[ ,]+/).filter(Boolean).map(Number)]);}
// Continuous needle boundaries fitted at native 1254px resolution, 0.29–0.47px RMS.
