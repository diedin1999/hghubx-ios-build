/**
 * Runs an mpv-style multi-pass GLSL shader chain on WebGL2.
 *
 * This is deliberately a narrow runner for the FSRCNNX detail preset, not a
 * full mpv shader host. Every pass is a full-screen fragment shader; saved
 * outputs are RGBA8 render targets.
 */

import { parseMpvShader, type MpvPass } from "./mpvShader";

type TextureTarget = {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  width: number;
  height: number;
};

type PassBinding = {
  name: string;
  isLuma: boolean;
  unit: number;
  sizeLoc: WebGLUniformLocation | null;
  targetSlot: number;
};

type PassRuntime = {
  pass: MpvPass;
  program: WebGLProgram;
  bindings: PassBinding[];
  outSizeLoc: WebGLUniformLocation | null;
  saveSlot: number;
  outWidth: number;
  outHeight: number;
};

function compile(gl: WebGL2RenderingContext, type: number, source: string, label: string) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error(`Unable to create shader: ${label}`);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? `Shader compile failed: ${label}`;
    gl.deleteShader(shader);
    throw new Error(`${label}: ${log}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string, label: string) {
  const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource, `${label}.vert`);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource, `${label}.frag`);
  const program = gl.createProgram();
  if (!program) throw new Error(`Unable to create program: ${label}`);
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? `Program link failed: ${label}`;
    gl.deleteProgram(program);
    throw new Error(`${label}: ${log}`);
  }
  return program;
}

type TextureFormat = "rgba8" | "rgba16f";

function createTexture(gl: WebGL2RenderingContext, width: number, height: number, format: TextureFormat, filter: number) {
  const texture = gl.createTexture();
  if (!texture) throw new Error("Unable to create detail texture");
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (format === "rgba16f") {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  }
  return texture;
}

export class DetailUpscaler {
  private readonly gl: WebGL2RenderingContext;
  private readonly passes: PassRuntime[];
  private readonly targetSlots: (TextureTarget | null)[];
  private readonly textureFormat: TextureFormat;
  private readonly filter: number;
  private readonly boundUnits: (WebGLTexture | null)[];
  private sourceWidth = 0;
  private sourceHeight = 0;
  private outputTexture: TextureTarget | null = null;
  private sizeKey = "";

  constructor(gl: WebGL2RenderingContext, vertexSource: string, shaderSource: string) {
    this.gl = gl;
    // FSRCNNX feature maps contain negative values; RGBA8 clamps them to zero
    // and visibly brightens/desaturates the network output. Prefer half-float
    // render targets and fall back to RGBA8 only when the device cannot render
    // to float textures.
    const canRenderFloat = Boolean(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
    const canFilterFloat = Boolean(gl.getExtension("OES_texture_float_linear") || gl.getExtension("OES_texture_half_float_linear"));
    this.textureFormat = canRenderFloat ? "rgba16f" : "rgba8";
    this.filter = canRenderFloat && !canFilterFloat ? gl.NEAREST : gl.LINEAR;
    const passes = parseMpvShader(shaderSource);
    const slotByName = new Map<string, number>();
    let maxUnits = 8;
    for (const pass of passes) {
      if (pass.save !== null && !slotByName.has(pass.save)) {
        slotByName.set(pass.save, slotByName.size);
      }
      if (pass.binds.length > maxUnits) maxUnits = pass.binds.length;
    }
    this.targetSlots = Array<TextureTarget | null>(slotByName.size).fill(null);
    this.boundUnits = Array<WebGLTexture | null>(maxUnits).fill(null);
    this.passes = passes.map(pass => {
      const program = link(gl, vertexSource, pass.fragment, pass.desc);
      gl.useProgram(program);
      const bindings: PassBinding[] = pass.binds.map((name, unit) => {
        const isLuma = name === "LUMA";
        const samplerLoc = gl.getUniformLocation(program, `u${name}`);
        if (samplerLoc !== null) gl.uniform1i(samplerLoc, unit);
        const sizeLoc = gl.getUniformLocation(program, isLuma ? "uLUMASize" : `u${name}Size`);
        const targetSlot = isLuma ? -1 : (slotByName.get(name) ?? -2);
        return { name, isLuma, unit, sizeLoc, targetSlot };
      });
      const outSizeLoc = gl.getUniformLocation(program, "uOutSize");
      const saveSlot = pass.save === null ? -1 : (slotByName.get(pass.save) ?? -1);
      return { pass, program, bindings, outSizeLoc, saveSlot, outWidth: 0, outHeight: 0 };
    });
    gl.useProgram(null);
  }

  get passCount() {
    return this.passes.length;
  }

  get detailSize() {
    return this.outputTexture ? { width: this.outputTexture.width, height: this.outputTexture.height } : null;
  }

  resize(sourceWidth: number, sourceHeight: number, outputWidth: number, outputHeight: number) {
    const key = `${sourceWidth}x${sourceHeight}:${outputWidth}x${outputHeight}`;
    if (key === this.sizeKey) return;
    this.disposeTargets();
    this.sourceWidth = sourceWidth;
    this.sourceHeight = sourceHeight;
    for (let i = 0; i < this.passes.length; i += 1) {
      const runtime = this.passes[i];
      runtime.outWidth = Math.max(1, Math.round(sourceWidth * runtime.pass.widthFactor));
      runtime.outHeight = Math.max(1, Math.round(sourceHeight * runtime.pass.heightFactor));
    }
    this.sizeKey = key;
  }

  private createRenderTarget(width: number, height: number, label: string): TextureTarget {
    const gl = this.gl;
    // Texture allocation changes the active unit's binding. Restore the cached sampler before drawing.
    gl.activeTexture(gl.TEXTURE0);
    const texture = createTexture(gl, width, height, this.textureFormat, this.filter);
    gl.bindTexture(gl.TEXTURE_2D, this.boundUnits[0]);
    const framebuffer = gl.createFramebuffer();
    if (!framebuffer) {
      gl.deleteTexture(texture);
      throw new Error(`Unable to create detail framebuffer: ${label}`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      throw new Error(`Incomplete detail framebuffer: ${label}`);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { texture, framebuffer, width, height };
  }

  private disposeTargets() {
    for (let i = 0; i < this.targetSlots.length; i += 1) {
      const target = this.targetSlots[i];
      if (!target) continue;
      this.gl.deleteFramebuffer(target.framebuffer);
      this.gl.deleteTexture(target.texture);
      this.targetSlots[i] = null;
    }
    if (this.outputTexture) {
      this.gl.deleteFramebuffer(this.outputTexture.framebuffer);
      this.gl.deleteTexture(this.outputTexture.texture);
      this.outputTexture = null;
    }
    this.boundUnits.fill(null);
  }

  private targetForSlot(slot: number, width: number, height: number, label: string) {
    const existing = this.targetSlots[slot];
    if (existing && existing.width === width && existing.height === height) return existing;
    if (existing) {
      this.gl.deleteFramebuffer(existing.framebuffer);
      this.gl.deleteTexture(existing.texture);
    }
    const target = this.createRenderTarget(width, height, label);
    this.targetSlots[slot] = target;
    return target;
  }

  render(videoTexture: WebGLTexture, vertexArray: WebGLVertexArrayObject): WebGLTexture {
    const gl = this.gl;
    if (!this.sourceWidth || !this.sourceHeight) throw new Error("Detail upscaler has no source size");
    gl.bindVertexArray(vertexArray);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    this.boundUnits.fill(null);

    for (let p = 0; p < this.passes.length; p += 1) {
      const runtime = this.passes[p];
      const { pass, bindings, saveSlot, outWidth, outHeight } = runtime;
      let target: TextureTarget;
      if (saveSlot < 0) {
        if (this.outputTexture && this.outputTexture.width === outWidth && this.outputTexture.height === outHeight) {
          target = this.outputTexture;
        } else {
          if (this.outputTexture) {
            gl.deleteFramebuffer(this.outputTexture.framebuffer);
            gl.deleteTexture(this.outputTexture.texture);
          }
          this.outputTexture = this.createRenderTarget(outWidth, outHeight, pass.desc);
          target = this.outputTexture;
        }
      } else {
        target = this.targetForSlot(saveSlot, outWidth, outHeight, pass.desc);
      }

      // Unbind only sampler units that still hold the destination texture to avoid feedback loops.
      for (let u = 0; u < this.boundUnits.length; u += 1) {
        if (this.boundUnits[u] === target.texture) {
          gl.activeTexture(gl.TEXTURE0 + u);
          gl.bindTexture(gl.TEXTURE_2D, null);
          this.boundUnits[u] = null;
        }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.viewport(0, 0, outWidth, outHeight);
      gl.useProgram(runtime.program);

      for (let b = 0; b < bindings.length; b += 1) {
        const binding = bindings[b];
        let tex: WebGLTexture;
        let inWidth: number;
        let inHeight: number;
        if (binding.isLuma) {
          tex = videoTexture;
          inWidth = this.sourceWidth;
          inHeight = this.sourceHeight;
        } else {
          const input = binding.targetSlot >= 0 ? this.targetSlots[binding.targetSlot] : null;
          if (!input) throw new Error(`Missing detail input "${binding.name}" for pass "${pass.desc}"`);
          tex = input.texture;
          inWidth = input.width;
          inHeight = input.height;
        }
        if (binding.sizeLoc !== null) gl.uniform2f(binding.sizeLoc, inWidth, inHeight);
        if (this.boundUnits[binding.unit] !== tex) {
          gl.activeTexture(gl.TEXTURE0 + binding.unit);
          gl.bindTexture(gl.TEXTURE_2D, tex);
          this.boundUnits[binding.unit] = tex;
        }
      }
      if (runtime.outSizeLoc !== null) gl.uniform2f(runtime.outSizeLoc, outWidth, outHeight);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!this.outputTexture) throw new Error("Detail upscaler produced no output");
    return this.outputTexture.texture;
  }

  dispose() {
    const gl = this.gl;
    this.disposeTargets();
    for (const runtime of this.passes) gl.deleteProgram(runtime.program);
  }
}
