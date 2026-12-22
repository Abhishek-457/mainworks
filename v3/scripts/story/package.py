"""Build an offline presentation from the browser captures."""
import json
from pathlib import Path
from zipfile import ZipFile
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.oxml.xmlchemy import OxmlElement
from pptx.util import Inches
from pptx.enum.shapes import MSO_SHAPE

deck = Presentation()
deck.slide_width, deck.slide_height = Inches(40 / 3), Inches(7.5)
deck.core_properties.title = "Mainworks • Why a software factory?"
data = json.loads(Path("slides.json").read_text())
slides = [deck.slides.add_slide(deck.slide_layouts[6]) for _ in data]

def box(rect):
    return tuple(round(rect[k] * deck.slide_width / 1600) for k in ("x", "y", "width", "height"))

film = next(s for s, d in zip(slides, data) if d.get("movie"))
for i, (slide, info) in enumerate(zip(slides, data), 1):
    pic = slide.shapes.add_picture(f"slide-{i}.png", 0, 0, deck.slide_width, deck.slide_height)
    pic._element.nvPicPr.cNvPr.set("descr", info["text"])
    notes = info["text"]
    if slide == film:
        slide.shapes.add_movie("story.mp4", *box(info["movie"]), poster_frame_image="poster.jpg", mime_type="video/mp4")
        notes += "\n" + Path("story.vtt").read_text().split("\n",2)[2]
    if info.get("watch"):
        link = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, *box(info["watch"]))
        link.fill.solid()
        link.fill.fore_color.rgb = RGBColor(0,0,0)
        alpha = OxmlElement("a:alpha")
        alpha.set("val", "0")
        link._element.spPr.solidFill[0].append(alpha)
        link.line.fill.background()
        link.click_action.target_slide = film
    slide.notes_slide.notes_text_frame.text = notes
deck.save("Mainworks.pptx")
assert len(Presentation("Mainworks.pptx").slides) == len(data)
with ZipFile("Mainworks.pptx") as z:
    assert z.testzip() is None
    assert any(z.read(k) == Path("story.mp4").read_bytes() for k in z.namelist() if k.endswith(".mp4"))
