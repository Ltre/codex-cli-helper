package main

import (
	"bytes"
	_ "embed"
	"image"
	"image/draw"
	"image/png"
	"sync"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
)

const appName = "Codex 托儿所"

//go:embed assets/icon-child-256.png
var brandPNG []byte

//go:embed assets/icon-child-raw.png
var loginPNG []byte

var brandImage = sync.OnceValue(func() *unison.Image {
	image, _ := unison.NewImageFromBytes(brandPNG, geom.NewPoint(29.0/256, 29.0/256))
	return image
})

var loginImage = sync.OnceValue(func() *unison.Image {
	source, err := png.Decode(bytes.NewReader(loginPNG))
	if err != nil {
		return nil
	}
	bounds := source.Bounds()
	visible := image.Rectangle{Min: bounds.Max, Max: bounds.Min}
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			_, _, _, alpha := source.At(x, y).RGBA()
			if alpha >= 0x1000 {
				visible.Min.X, visible.Min.Y = min(visible.Min.X, x), min(visible.Min.Y, y)
				visible.Max.X, visible.Max.Y = max(visible.Max.X, x+1), max(visible.Max.Y, y+1)
			}
		}
	}
	if visible.Empty() {
		return nil
	}
	raster := image.NewNRGBA(image.Rect(0, 0, visible.Dx(), visible.Dy()))
	draw.Draw(raster, raster.Bounds(), source, visible.Min, draw.Src)
	art, _ := unison.NewImageFromPixels(raster.Rect.Dx(), raster.Rect.Dy(), raster.Pix, geom.NewPoint(1, 1))
	return art
})

func brandMark() unison.Drawable { return brandImage() }
