#!/usr/bin/env python3
"""Deterministic synthetic delivery baseline; does not call a model or a data provider."""
from __future__ import annotations
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
from decimal import Decimal
from types import SimpleNamespace


def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()
def load(path):
    spec=importlib.util.spec_from_file_location(path.stem,path);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module);return module


def verify(root: Path):
    from docx import Document
    from docx.shared import Pt
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Font, PatternFill
    from pptx import Presentation
    from pptx.util import Inches
    root.mkdir(parents=True,exist_ok=True); templates=root/'templates';outputs=root/'outputs';templates.mkdir(exist_ok=True);outputs.mkdir(exist_ok=True)
    source='Synthetic fixture FY2025 | consolidated | CNY millions | revenue 100 | margin 0.12'
    source_path=root/'source.txt';source_path.write_text(source,encoding='utf-8')
    doc=Document();doc.styles['Normal'].font.name='Arial';doc.styles['Normal'].font.size=Pt(11)
    doc.sections[0].header.paragraphs[0].text='Research delivery · synthetic fixture'
    doc.add_heading('{{title}}',0);doc.add_paragraph('{{summary}}');doc.add_paragraph('{{source}}');doc.save(templates/'research.docx')
    doc=Document(templates/'research.docx')
    replacements={'{{title}}':'FY2025 operating snapshot','{{summary}}':'Revenue: CNY 100 million. At the explicit margin assumption of 12%, profit is CNY 12 million. These are synthetic verification figures.','{{source}}':source}
    for paragraph in doc.paragraphs:
        for run in paragraph.runs:
            for key,value in replacements.items():run.text=run.text.replace(key,value)
    doc.save(outputs/'brief.docx')
    workbook=Workbook();workbook.active.title='Inputs'
    for name in ['Calc','Summary','Checks','Sources']:workbook.create_sheet(name)
    for sheet in workbook:
        sheet.append(['Synthetic financial model','Value','Basis']);sheet.column_dimensions['A'].width=38;sheet.column_dimensions['B'].width=24;sheet.column_dimensions['C'].width=50
        for cell in sheet[1]:cell.font=Font(bold=True,color='FFFFFF');cell.fill=PatternFill('solid',fgColor='244B60')
    workbook.save(templates/'model.xlsx');workbook=load_workbook(templates/'model.xlsx')
    inputs=[('Revenue',100),('Margin assumption',.12),('FCF year 1',10),('FCF year 2',12),('WACC assumption',.10),('Terminal growth assumption',.03),('Debt',50),('Cash',20),('Diluted shares',10)]
    for label,value in inputs:workbook['Inputs'].append([label,value,'FY2025 · CNY millions · consolidated / explicit assumption'])
    calc=[('Profit','=Inputs!B2*Inputs!B3'),('PV FCF year 1','=Inputs!B4/(1+Inputs!B6)'),('PV FCF year 2','=Inputs!B5/(1+Inputs!B6)^2'),('PV terminal value','=Inputs!B5*(1+Inputs!B7)/(Inputs!B6-Inputs!B7)/(1+Inputs!B6)^2'),('Enterprise value','=SUM(B3:B5)'),('Equity value','=B6-Inputs!B8+Inputs!B9'),('Value per share','=B7/Inputs!B10')]
    for label,formula in calc:workbook['Calc'].append([label,formula])
    for label,formula in [('Profit','=Calc!B2'),('Enterprise value','=Calc!B6'),('Equity value','=Calc!B7'),('Value per share','=Calc!B8')]:workbook['Summary'].append([label,formula])
    workbook['Checks'].append(['Profit reconciles','=ABS(Summary!B2-Inputs!B2*Inputs!B3)<0.000001'])
    workbook['Checks'].append(['WACC exceeds terminal growth','=Inputs!B6>Inputs!B7'])
    workbook['Sources'].append([source,sha(source_path),'Synthetic local reference; not provider data'])
    workbook.save(outputs/'model.xlsx')
    presentation=Presentation();presentation.slide_width=Inches(13.333);presentation.slide_height=Inches(7.5)
    slide=presentation.slides.add_slide(presentation.slide_layouts[1]);slide.shapes.title.text='{{title}}';slide.placeholders[1].text='{{summary}}';presentation.save(templates/'research.pptx')
    presentation=Presentation(templates/'research.pptx');presentation.slides[0].shapes.title.text='FY2025 operating snapshot'
    presentation.slides[0].placeholders[1].text='Revenue: CNY 100 million\nMargin assumption: 12%\nCalculated profit: CNY 12 million\n\n'+source
    presentation.save(outputs/'deck.pptx')
    original_hashes={path.name:sha(path) for path in templates.iterdir()}
    # The files remain native and editable after reopening through their native format libraries.
    assert Document(outputs/'brief.docx').sections[0].header.paragraphs[0].text==Document(templates/'research.docx').sections[0].header.paragraphs[0].text
    assert load_workbook(outputs/'model.xlsx')['Inputs']['A1'].fill.fgColor.rgb==load_workbook(templates/'model.xlsx')['Inputs']['A1'].fill.fgColor.rgb
    assert len(Presentation(outputs/'deck.pptx').slides[0].shapes)>1
    repo=Path(__file__).resolve().parents[2]
    xlsx=load(repo/'skills/xlsx/scripts/validate_xlsx.py').validate(outputs/'model.xlsx',False)
    model=load(repo/'skills/financial-model/scripts/validate_model.py').validate(SimpleNamespace(input=outputs/'model.xlsx',inputs=['Inputs'],calc=['Calc'],outputs=['Summary'],checks=['Checks'],allow_cycles=False))
    assert not xlsx['errors'],xlsx;assert not model['errors'],model
    ev=Decimal(10)/Decimal('1.1')+Decimal(12)/Decimal('1.1')**2+Decimal(12)*Decimal('1.03')/(Decimal('.1')-Decimal('.03'))/Decimal('1.1')**2
    expected={'B2':Decimal(12),'B3':ev,'B4':ev-30,'B5':(ev-30)/10}
    assert original_hashes=={path.name:sha(path) for path in templates.iterdir()}
    report={'scope':'3 synthetic Office fixtures; 4 deterministic spreadsheet outputs; no online model/provider calls','fixtureStructurePassed':True,'editableFormats':['docx','xlsx','pptx'],'recalculation':'Pending Cata Office sidecar verification against independent Decimal outputs','expectedOutputs':{cell:str(value) for cell,value in expected.items()},'sourceDigest':sha(source_path),'templatesPreserved':True,'artifacts':{path.name:sha(path) for path in outputs.iterdir()},'unmeasured':['online source recall','live model artifact quality','licensed provider authorization/latency','Cata Office native save round trip','Windows desktop rendering'],'validators':{'xlsx':xlsx,'financialModel':model}}
    (root/'baseline.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8');return report

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--output-dir',type=Path,required=True);args=parser.parse_args();result=verify(args.output_dir.resolve());print(json.dumps({key:result[key] for key in ['fixtureStructurePassed','scope','editableFormats','recalculation','unmeasured']},ensure_ascii=False,indent=2))
