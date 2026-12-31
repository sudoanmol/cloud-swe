/** How many agents there are. The shader's loops need it as a constant. */
export const AGENTS = 5;

export const VERTEX = `#version 300 es
in vec2 corner;
void main() { gl_Position = vec4(corner, 0., 1.); }`;

/**
 * One fragment is one of the picture's large pixels. Every cloud is a heap of balls, lit from the upper left and drawn in
 * five colours, with an ordered pattern of dots (Bayer) where one goes over into the next. The pattern moves along with
 * its cloud, in whole pixels, so nothing shimmers.
 */
export const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform vec2 size;
uniform float time;
uniform float cleared;
uniform float night;
uniform vec2 sway;
uniform vec2 middle;
/** Where the pointer blows the clouds apart, and how hard. */
uniform vec3 wind;
uniform vec2 agents[${AGENTS}];
uniform sampler2D sprites;
out vec4 color;

float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * .1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}

float bayer(vec2 p) {
  ivec2 q = ivec2(mod(p, 8.));
  int x = q.x ^ q.y, v = 0;
  for (int bit = 0; bit < 3; bit++) v = v << 2 | (x >> bit & 1) << 1 | (q.y >> bit & 1);
  return (float(v) + .5) / 64.;
}

vec3 skyAt(float t, float dots) {
  vec3 day[6] = vec3[6](vec3(.227, .522, .871), vec3(.337, .627, .925), vec3(.463, .722, .957), vec3(.604, .808, .976), vec3(.745, .882, .988), vec3(.878, .945, .992));
  vec3 dark[6] = vec3[6](vec3(.027, .039, .090), vec3(.039, .059, .133), vec3(.055, .086, .188), vec3(.078, .125, .255), vec3(.114, .180, .337), vec3(.169, .255, .435));
  int i = int(clamp(t * 5. + dots, 0., 5.));
  return mix(day[i], dark[i], night);
}

vec3 cloudAt(float t, float dots) {
  vec3 day[5] = vec3[5](vec3(.498, .655, .863), vec3(.631, .765, .925), vec3(.784, .878, .965), vec3(.918, .957, .992), vec3(1));
  vec3 dark[5] = vec3[5](vec3(.094, .129, .247), vec3(.141, .188, .337), vec3(.208, .271, .447), vec3(.306, .384, .584), vec3(.486, .569, .769));
  int i = int(clamp(t * 4. + dots, 0., 4.));
  return mix(day[i], dark[i], night);
}

void ball(vec2 p, vec2 at, float r, float nearer, inout float top, inout vec3 normal) {
  vec2 d = p - at;
  float q = r * r - dot(d, d);
  if (q <= 0.) return;
  float h = sqrt(q);
  if (h + nearer <= top) return;
  top = h + nearer;
  normal = vec3(d, h) / r;
}

float lit(vec3 normal) { return dot(normal, vec3(-.46, -.72, .52)) * .5 + .5; }

/** Where a ball at this place is blown to. */
vec2 blown(vec2 at, float s) {
  vec2 away = at - wind.xy;
  float reach = 40. + s * .5;
  return at + away / (length(away) + 6.) * wind.z * exp(-dot(away, away) / (reach * reach));
}

/** A bank of cloud along the whole width: low in the middle, towering at the sides. */
void bank(inout vec3 seen, inout bool isCloud, vec2 p, vec2 drift, float base, float s, float rise, float haze, float seed) {
  if (p.y < base - rise * 1.25 - s * 2. - wind.z) return;
  vec2 q = p + drift;
  vec2 rough = q + (vec2(noise(q / s * 4. + seed), noise(q / s * 4. + seed + 40.)) - .5) * s * .24;
  float wide = s * 1.15, top = -1e4;
  vec3 normal = vec3(0);
  float cell = floor(q.x / wide);
  for (int row = 0; row < 4; row++) {
    for (int c = -1; c <= 1; c++) {
      vec2 id = vec2(cell + float(c), float(row) + seed);
      float x = (id.x + .5 + (hash(id) - .5) * .8) * wide;
      float side = abs(x - drift.x - middle.x) / size.x * 2.;
      float height = rise * smoothstep(.12, 1.05, side) * (.65 + .6 * hash(vec2(id.x, seed + 9.)));
      float y = base - height * (1. - float(row) * .24) + float(row) * s * .5 + (hash(id + 7.) - .5) * s * .5;
      float r = s * (.5 + .4 * hash(id + 3.));
      // It swells and sinks, each ball at its own pace.
      float breath = sin(time * (.35 + .4 * hash(id + 5.)) + hash(id + 6.) * 6.28);
      y -= breath * s * .09;
      r *= 1. + breath * .05;
      vec2 at = blown(vec2(x, y) - drift, s) + drift;
      ball(rough, at, r, float(row) * s * .32, top, normal);
      ball(rough, at + vec2(r * .7, breath * s * .08 - r * .35), r * .55, float(row) * s * .32 + r * .25, top, normal);
    }
  }
  float below = p.y - base - s * 1.3;
  if (top < -1e3 && below < 0.) return;
  isCloud = true;
  float t = top < -1e3 ? .3 : lit(normal);
  t = pow(t, 1.2) * 1.1 - smoothstep(-s, s * 3.2, p.y - base) * .42;
  // The hollow that the wind leaves lies in the shade.
  vec2 away = p - wind.xy;
  t -= wind.z * .016 * exp(-dot(away, away) / 700.);
  vec3 c = cloudAt(clamp(t, 0., 1.), bayer(q));
  // Far away the air lies in between.
  seen = haze > bayer(q + 3.) ? mix(c, skyAt(.92, .5), .55) : mix(c, skyAt(.92, .5), haze * .45);
}

/** The small cloud that an agent rides: a part behind it, and one in front of its feet. */
void puff(inout vec3 seen, vec2 p, vec2 at, bool front) {
  vec2 d = p - at;
  if (abs(d.x) > 26. || d.y < -14. || d.y > 7.) return;
  float top = -1e4;
  vec3 normal = vec3(0);
  vec2 rough = d + (vec2(noise(d / 3. + 9.), noise(d / 3. + 50.)) - .5) * 1.8;
  if (front) {
    ball(rough, vec2(-15, 4), 5., 0., top, normal);
    ball(rough, vec2(-8, 2), 6.2, 1., top, normal);
    ball(rough, vec2(1, 3.5), 7., 2., top, normal);
    ball(rough, vec2(10, 2), 6., 1., top, normal);
    ball(rough, vec2(17, 4.5), 4.5, 0., top, normal);
  } else {
    ball(rough, vec2(-10, -2), 6.5, 0., top, normal);
    ball(rough, vec2(9, -3), 6.5, 0., top, normal);
  }
  if (top < -1e3) return;
  seen = cloudAt(clamp(pow(lit(normal), 1.1) + (front ? .04 : -.12) - max(d.y, 0.) * .035, 0., 1.), bayer(d));
}

void main() {
  vec2 p = floor(vec2(gl_FragCoord.x, size.y - gl_FragCoord.y));
  float dots = bayer(p), far = length((p - middle) / size.y);
  // Parts from the middle outwards.
  if (cleared * 1.7 - far > dots * .5 + .02) discard;

  vec2 light = floor(size * vec2(.16, .12) - sway * 4.);
  float glow = exp(-length(p - light) / size.y * 3.2);
  vec3 seen = skyAt(p.y / size.y * 1.08 + glow * mix(.45, .28, night), dots);

  if (night > .5) {
    float star = hash(p + 11.);
    float blink = sin(time * (.6 + hash(p) * 1.6) + star * 900.);
    if (star > .9975 && blink > -.6 && p.y < size.y * .72) seen = star > .9993 ? vec3(.93, .95, 1.) : vec3(.43, .51, .72);
    float moon = length(p - light), bite = length(p - light - vec2(5, -3));
    if (moon < 11. && bite > 9.) seen = moon < 9.5 || dots > .4 ? vec3(.98, .95, .84) : vec3(.80, .80, .78);
  }

  float h = size.y, u = min(h, size.x * 1.15);
  bool isCloud = false;
  bank(seen, isCloud, p, floor(vec2(time * 1.2, 0) + sway * vec2(6, 3)), h * .80, u * .085, u * .20, .55, 3.);
  bank(seen, isCloud, p, floor(vec2(time * 2.4 + 90., 0) + sway * vec2(14, 6)), h * .87, u * .115, u * .30, .22, 17.);
  bank(seen, isCloud, p, floor(vec2(time * 4.2 + 40., 0) + sway * vec2(28, 12)), h * .96, u * .15, u * .30, 0., 31.);
  // An agent throws its shadow on the clouds that it flies past.
  for (int i = 0; i < ${AGENTS}; i++) {
    vec2 d = (p - agents[i] - vec2(4, 9)) / vec2(23, 9);
    if (isCloud && dot(d, d) + dots * .5 < 1.) seen = cloudAt(.22, dots);
  }
  for (int i = 0; i < ${AGENTS}; i++) puff(seen, p, agents[i], false);
  vec4 sprite = texelFetch(sprites, ivec2(p), 0);
  if (sprite.a > .5) seen = sprite.rgb;
  for (int i = 0; i < ${AGENTS}; i++) puff(seen, p, agents[i], true);
  color = vec4(seen, 1.);
}`;
